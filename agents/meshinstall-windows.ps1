# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# The server fills in the {{...}} values. Run with: irm '<server>/meshinstall.ps1?id=<group>' | iex
# The script block keeps the variables and preferences out of the caller's session
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # The progress bar makes downloads very slow on Windows PowerShell

    $server = '{{SERVER}}'
    $settingsQuery = '{{SETTINGSQUERY}}'
    $keyQuery = '{{KEYQUERY}}'
    $action = '{{ACTION}}'
    $prompt = '{{PROMPT}}'
    $hashes = @{ 3 = '{{HASH3}}'; 4 = '{{HASH4}}'; 43 = '{{HASH43}}' }

    # Windows PowerShell starts without TLS 1.2, and 3072 is Tls12 where the enum does not have the name yet
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]3072

    # A 32-bit PowerShell on 64-bit Windows reports x86 and keeps the real architecture in PROCESSOR_ARCHITEW6432
    $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $arch = switch ($cpu) { 'AMD64' { 4 } 'ARM64' { 43 } default { 3 } }
    if (-not $hashes[$arch]) { throw "The server has no agent for this processor ($cpu)." }

    # A window works whatever happens to the console input, but needs a desktop. SSH and services run in session 0, which has none.
    $gui = $false
    if ([Environment]::UserInteractive -and ([Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0)) {
        try { Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $gui = $true } catch { }
    }

    # Kept as a script block so the hidden PowerShell that shows the Connect window gets the same functions
    $formCode = {
        function New-MeshForm([string]$title, [string]$text) {
            $form = New-Object Windows.Forms.Form
            $form.Text = $title
            $form.FormBorderStyle = 'FixedDialog'
            $form.MaximizeBox = $false
            $form.MinimizeBox = $false
            $form.StartPosition = 'CenterScreen'
            $form.TopMost = $true
            $form.AutoSize = $true
            $form.AutoSizeMode = 'GrowAndShrink'
            $form.Padding = New-Object Windows.Forms.Padding 12
            $form.add_Shown({ $this.Activate() })
            $layout = New-Object Windows.Forms.FlowLayoutPanel
            $layout.FlowDirection = 'TopDown'
            $layout.AutoSize = $true
            $label = New-Object Windows.Forms.Label
            $label.Text = $text
            $label.AutoSize = $true
            $label.MaximumSize = New-Object Drawing.Size 420, 0
            $label.Margin = New-Object Windows.Forms.Padding 0, 0, 0, 12
            $buttons = New-Object Windows.Forms.FlowLayoutPanel
            $buttons.AutoSize = $true
            $layout.Controls.Add($label)
            $layout.Controls.Add($buttons)
            $form.Controls.Add($layout)
            return $form
        }

        # The clicked button's Tag ends up in the form's Tag
        function Add-MeshButton($form, [string]$text, $tag) {
            $button = New-Object Windows.Forms.Button
            $button.Text = $text
            $button.Tag = $tag
            $button.AutoSize = $true
            $button.add_Click({ $f = $this.FindForm(); $f.Tag = $this.Tag; $f.Close() })
            $form.Controls[0].Controls[1].Controls.Add($button)
        }

        # The agent's own dialog also runs without elevation when the UAC prompt is refused
        function Start-MeshTempAgent([string]$exe, [int]$exitPid) {
            $start = @{ FilePath = $exe; ArgumentList = 'connect', '--disableUpdate=1', '--hideConsole=1', "--exitPID=$exitPid"; WindowStyle = 'Hidden'; PassThru = $true }
            try { Start-Process @start -Verb RunAs -ErrorAction Stop } catch { Start-Process @start -ErrorAction Stop }
        }
    }
    . $formCode

    # Runs in a hidden PowerShell of its own, so the window that started this script can be closed while the agent stays connected
    $connectCode = {
        param($exe, $dir, $groupName, $title)
        $helper = $null
        $agent = $null
        try {
            # The agent ends when the process named in --exitPID ends, and this PowerShell may not stop an elevated agent directly.
            # So that process is a hidden helper that waits for this PowerShell: stopping the helper disconnects.
            $helper = Start-Process powershell.exe -ArgumentList '-NoProfile', '-NonInteractive', '-Command', "Wait-Process -Id $PID" -WindowStyle Hidden -PassThru
            $agent = Start-MeshTempAgent $exe $helper.Id
            $form = New-MeshForm $title "Connected to device group $groupName as a temporary agent.`r`n`r`nClick Disconnect or close this window to stop the agent."
            Add-MeshButton $form 'Disconnect' $null
            # Closes the window when the agent stops by itself
            $timer = New-Object Windows.Forms.Timer
            $timer.Interval = 500
            $timer.Tag = @($agent, $form)
            $timer.add_Tick({ if ($this.Tag[0].HasExited) { $this.Tag[1].Close() } })
            $timer.Start()
            [void]$form.ShowDialog()
            $timer.Dispose()
            $form.Dispose()
        } catch {
            # Nothing else of this PowerShell is visible
            [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, $title)
        } finally {
            if ($helper -ne $null) { Stop-Process -Id $helper.Id -Force -ErrorAction SilentlyContinue }
            if ($agent -ne $null) { [void]$agent.WaitForExit(10000) }
            Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    # Closing the window ends the script before its cleanup, so remove what earlier runs left behind.
    # A running agent's exe cannot be deleted, so its folder is kept, and so is a new one without an exe, which may be another run still downloading.
    foreach ($old in @(Get-ChildItem $env:TEMP -Directory -Filter 'meshagent-*' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^meshagent-[0-9a-f]{8}$' })) {
        $oldExe = Join-Path $old.FullName 'meshagent.exe'
        if (Test-Path $oldExe) {
            try { Remove-Item $oldExe -Force } catch { continue }
        } elseif ($old.CreationTime -gt (Get-Date).AddHours(-1)) {
            continue
        }
        Remove-Item $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }

    $dir = Join-Path $env:TEMP ('meshagent-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $dir | Out-Null
    $exe = Join-Path $dir 'meshagent.exe'
    $msh = Join-Path $dir 'meshagent.msh'
    $helper = $null
    $agent = $null
    $detached = $false
    try {
        Invoke-WebRequest "${server}meshagents?id=$arch&raw=1$keyQuery" -OutFile $exe -UseBasicParsing
        Invoke-WebRequest "${server}meshsettings?$settingsQuery$keyQuery" -OutFile $msh -UseBasicParsing

        $stream = [IO.File]::OpenRead($exe)
        try { $hash = [BitConverter]::ToString([Security.Cryptography.SHA384]::Create().ComputeHash($stream)).Replace('-', '') } finally { $stream.Close() }
        if ($hash -ne $hashes[$arch]) { throw 'The downloaded agent does not match the hash given by the server.' }

        $settings = @{}
        foreach ($line in [IO.File]::ReadAllLines($msh)) { if ($line -match '^([^=]+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] } }
        $title = if ($settings['fileName']) { $settings['fileName'] } elseif ($settings['displayName']) { $settings['displayName'] } else { 'Mesh Agent' }
        Write-Host "Device group: $($settings['MeshName'])"
        Write-Host "Server:       $($settings['MeshServer'])"

        # InstallFlags limits the choices the same way the agent's own dialog does
        $flags = 0
        if ($settings['InstallFlags']) { $flags = [int]$settings['InstallFlags'] -band 3 }
        $allowed = @(switch ($flags) { 1 { 'connect' } 2 { 'install'; 'uninstall' } 3 { 'uninstall' } default { 'install'; 'connect'; 'uninstall' } })

        if ($action -ne '') {
            if ($allowed -notcontains $action) { throw "This device group does not allow '$action'." }
        } else {
            # Uninstall is never offered, it has to be asked for with action=uninstall
            $choices = @($allowed | Where-Object { $_ -ne 'uninstall' })
            if (($prompt -eq '1') -and ($choices.Count -gt 1) -and $gui) {
                $form = New-MeshForm $title "Device group: $($settings['MeshName'])`r`n`r`nWhat do you want to do?"
                foreach ($c in $choices) { Add-MeshButton $form ($c.Substring(0, 1).ToUpper() + $c.Substring(1)) $c }
                Add-MeshButton $form 'Cancel' $null
                [void]$form.ShowDialog()
                if ($form.Tag) { $action = $form.Tag }
                $form.Dispose()
            } elseif (($prompt -eq '1') -and ($choices.Count -gt 1)) {
                $labels = @($choices | ForEach-Object { '&' + $_.Substring(0, 1).ToUpper() + $_.Substring(1) }) + '&Quit'
                $choice = $Host.UI.PromptForChoice($title, 'What do you want to do?', [System.Management.Automation.Host.ChoiceDescription[]]$labels, 0)
                if ($choice -lt $choices.Count) { $action = $choices[$choice] }
            } else {
                $action = $allowed[0]
            }
        }

        if (($action -eq 'install') -or ($action -eq 'uninstall')) {
            # Without --copy-msh the installed service gets no settings, because the .msh is not inside the agent
            $exeArgs = if ($action -eq 'install') { '-fullinstall', '--copy-msh=1' } else { '-fulluninstall' }
            # The result goes into $LASTEXITCODE, because exit would close the PowerShell that runs this script
            try {
                $p = Start-Process $exe -ArgumentList $exeArgs -Verb RunAs -Wait -PassThru
                $global:LASTEXITCODE = $p.ExitCode
                Write-Host "The $($action)er ended with exit code $($p.ExitCode)."
            } catch {
                $global:LASTEXITCODE = 1
                throw "The $($action)er did not run. $($_.Exception.Message)"
            }
        } elseif (($action -eq 'connect') -and $gui) {
            $quote = { "'" + ([string]$args[0]).Replace("'", "''") + "'" }
            $code = "`$ErrorActionPreference = 'Stop'`r`nAdd-Type -AssemblyName System.Windows.Forms, System.Drawing`r`n" + $formCode.ToString() + "`r`n& {" + $connectCode.ToString() + "} " + (& $quote $exe) + ' ' + (& $quote $dir) + ' ' + (& $quote $settings['MeshName']) + ' ' + (& $quote $title)
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
            # Start-Process -WindowStyle Hidden also hides the first window the new process shows, which is the Connect window.
            # CreateNoWindow only leaves out the console.
            $psi = New-Object Diagnostics.ProcessStartInfo (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'), "-NoProfile -NonInteractive -EncodedCommand $encoded"
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            [void][Diagnostics.Process]::Start($psi)
            $detached = $true
            Write-Host "The agent is started from a separate $title window. This window can be closed."
        } elseif ($action -eq 'connect') {
            # The agent ends when the process named in --exitPID ends, and this PowerShell may not stop an elevated agent directly.
            # So that process is a hidden helper that waits for this PowerShell: stopping the helper disconnects, and so does closing the window.
            $helper = Start-Process powershell.exe -ArgumentList '-NoProfile', '-NonInteractive', '-Command', "Wait-Process -Id $PID" -WindowStyle Hidden -PassThru
            $agent = Start-MeshTempAgent $exe $helper.Id
            if ([Console]::IsInputRedirected) {
                Write-Host 'Connected as a temporary agent. Press Enter or close this window to disconnect.'
                [void][Console]::In.ReadLine()
            } else {
                Write-Host 'Connected as a temporary agent. Press Q or close this window to disconnect.'
                while (-not $agent.HasExited) {
                    if ([Console]::KeyAvailable -and ([Console]::ReadKey($true).Key -eq 'Q')) { break }
                    Start-Sleep -Milliseconds 250
                }
            }
            if ($agent.HasExited) { Write-Host 'The agent has stopped.' } else { Write-Host 'Disconnected.' }
        }
    } finally {
        # Also runs on Ctrl+C, so the agent never outlives the script
        if ($helper -ne $null) { Stop-Process -Id $helper.Id -Force -ErrorAction SilentlyContinue }
        if ($agent -ne $null) { [void]$agent.WaitForExit(10000) }
        # After the hand-off the hidden PowerShell owns the folder and removes it
        if (-not $detached) { Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
