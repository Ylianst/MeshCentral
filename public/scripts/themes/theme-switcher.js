var MeshCentralTheme = (function () {
  var darkBaseThemes = { cyborg: true, darkly: true, solar: true, vapor: true };

  // Themes that are a stylesheet of their own on top of the default Bootstrap.
  var addedThemes = { skyline: "styles/themes/skyline/theme.css" };

  /**
   * Return a safe theme key for storage, comparisons, and stylesheet paths.
   * Valid theme names are lowercased, for example "Materia" becomes "materia".
   * Missing, non-string, or unsafe values return "default".
   *
   * @param {string} theme Theme name selected by the user or loaded from localStorage.
   * @returns {string} Normalized theme key, or "default" when the input is invalid.
   */
  function normalizeTheme(theme) {
    if ((typeof theme !== "string") || !/^[a-z0-9_-]+$/i.test(theme)) return "default";
    return theme.toLowerCase();
  }

  // The pages that the classic and the modern UI share have the site style of the server on the script tag of this file.
  // They only get the look of the modern UI if the server or this browser uses it, and stay as they are for the classic UI.
  var tag = document.currentScript, sharedPage = tag.hasAttribute("data-sitestyle");
  var modernPage = sharedPage && ((tag.getAttribute("data-sitestyle") === "3") || (localStorage.getItem("uiViewMode") === "3"));
  // The night mode set on the server: 1 is always dark, 2 is always light
  var fixedMode = (modernPage && /^[12]$/.test(tag.getAttribute("data-nightmode"))) ? tag.getAttribute("data-nightmode") : null;
  var basePath = sharedPage ? tag.src.replace(/scripts\/themes\/[^\/]*$/, "") : "";

  // Build the Bootswatch stylesheet URL for a normalized theme key.
  function getThemeHref(theme) {
    var normalizedTheme = normalizeTheme(theme);
    if (addedThemes[normalizedTheme]) normalizedTheme = "default";
    var safeTheme = (normalizedTheme != "default") ? encodeURIComponent(normalizedTheme) : encodeURIComponent("..");
    return basePath + "styles/themes/" + safeTheme + "/bootstrap-min.css";
  }

  // Identify Bootswatch themes whose base palette is dark even before night mode.
  function isDarkBaseTheme(theme) {
    return darkBaseThemes[normalizeTheme(theme)] === true;
  }

  // Apply the selected theme stylesheet to the active page.
  function applyTheme(theme) {
    var themeStylesheet = document.getElementById("theme-stylesheet");
    if (themeStylesheet) {
      themeStylesheet.onload = styleAmtFrame;
      themeStylesheet.href = getThemeHref(theme);
    }
    applyAddedTheme(theme);
  }

  // Load or remove the stylesheet of an added theme. It goes before custom.css, so that still has the last word.
  function applyAddedTheme(theme) {
    var link = document.getElementById("theme-added"), href = addedThemes[normalizeTheme(theme)];
    if (sharedPage && !modernPage) return;
    if (href && !link) {
      var after = document.querySelector('link[href*="select2-bootstrap"], link[href$="styles/style.css"]');
      if (!after) return;
      link = document.createElement("link");
      link.id = "theme-added";
      link.rel = "stylesheet";
      link.href = href;
      link.onload = function () { applyChartColors(); styleAmtFrame(); };
      after.parentNode.insertBefore(link, after.nextSibling);
    } else if (!href && link) {
      link.remove();
    }
    showNightModeSwitch();
  }

  // Swap the stylesheet of the classic UI for the ones of the modern UI. Written into the page, so nothing is measured or drawn before they are loaded.
  function loadModernPage() {
    var classic = document.querySelector('link[href$="styles/style.css"]'), theme = localStorage.getItem("theme"), added = addedThemes[normalizeTheme(theme)];
    if (classic) classic.remove();
    document.documentElement.classList.add("modern-page");
    var write = function (href, id) {
      href = href.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      document.write('<link rel="stylesheet" href="' + href + '"' + (id ? ' id="' + id + '"' : "") + ">");
    };
    write(basePath + "styles/style-bootstrap.css");
    write(getThemeHref(theme), "theme-stylesheet");
    write(basePath + "styles/modern-pages.css");
    if (added) write(basePath + added, "theme-added");
    applyNightMode();
  }

  // Charts are drawn on a canvas, where a stylesheet can't reach: give them the text and line colors of an added theme.
  var chartColors = null;
  function applyChartColors() {
    if (typeof Chart === "undefined") return;
    if (chartColors == null) chartColors = { color: Chart.defaults.color, borderColor: Chart.defaults.borderColor };
    var rgb = document.getElementById("theme-added") ? getComputedStyle(document.documentElement).getPropertyValue("--bs-secondary-color-rgb").trim() : "";
    var color = rgb ? "rgb(" + rgb + ")" : chartColors.color;
    if (Chart.defaults.color === color) return;
    Chart.defaults.color = color;
    Chart.defaults.borderColor = rgb ? "rgba(" + rgb + ", 0.2)" : chartColors.borderColor;
    Object.keys(Chart.instances).forEach(function (id) {
      // A chart keeps its own copy of the colors of its axes
      var chart = Chart.instances[id], scales = chart.config.options.scales || {};
      Object.keys(scales).forEach(function (axis) {
        ["ticks", "title"].forEach(function (part) { if (scales[axis][part]) scales[axis][part].color = Chart.defaults.color; });
        ["grid", "border"].forEach(function (part) { if (scales[axis][part]) scales[axis][part].color = Chart.defaults.borderColor; });
      });
      chart.update();
    });
  }

  // The Intel AMT tab is a page of its own in a frame, where the stylesheets of this page can't reach: give it a stylesheet, and the colors and fonts of this page.
  var amtColors = ["body-color", "body-bg", "body-font-family", "tertiary-bg", "secondary-bg", "secondary-color", "border-color", "border-radius", "border-radius-sm", "border-radius-lg",
    "primary", "link-color", "warning-text-emphasis", "warning-bg-subtle", "danger-text-emphasis"];
  function styleAmtFrame() {
    var frame = document.getElementById("p14iframe"), doc = frame ? frame.contentDocument : null;
    if (!doc || !doc.head || !doc.getElementById("dialog")) return; // Not loaded yet
    if (!doc.getElementById("modern-amt")) {
      var link = doc.createElement("link");
      link.id = "modern-amt";
      link.rel = "stylesheet";
      link.href = new URL("styles/modern-amt.css", document.baseURI).href;
      doc.head.appendChild(link);
    }
    var root = doc.documentElement, colors = getComputedStyle(document.body);
    root.style.colorScheme = document.documentElement.getAttribute("data-bs-theme") || "light";
    amtColors.forEach(function (name) { root.style.setProperty("--bs-" + name, colors.getPropertyValue("--bs-" + name)); });
    ["primary", "success", "danger"].forEach(function (name) {
      var button = document.createElement("button");
      button.className = "btn btn-" + name;
      document.body.appendChild(button);
      var style = getComputedStyle(button);
      root.style.setProperty("--btn-" + name + "-color", style.color);
      root.style.setProperty("--btn-" + name + "-bg", style.backgroundColor);
      root.style.setProperty("--btn-" + name + "-border", style.borderTopColor);
      button.remove();
    });
  }

  // Night mode setting: "0" follows the system, "1" is dark, "2" is light.
  function getNightMode() {
    return localStorage.getItem("nightMode") || "0";
  }

  // The main page has its own setNightMode(). The login page only needs the attribute the themes look at.
  function applyNightMode() {
    if (typeof setNightMode === "function") {
      setNightMode();
    } else if (modernPage || (!sharedPage && document.getElementById("theme-added"))) {
      var mode = fixedMode || getNightMode();
      var dark = (mode == "1") || ((mode != "2") && window.matchMedia("(prefers-color-scheme: dark)").matches);
      if (modernPage && isDarkBaseTheme(localStorage.getItem("theme"))) dark = true;
      document.documentElement.setAttribute("data-bs-theme", dark ? "dark" : "light");
    }
    showNightModeSwitch();
  }

  // The light, system or dark buttons, for the themes that style them, unless the server fixes the mode.
  function showNightModeSwitch() {
    applyChartColors();
    styleAmtFrame();
    var box = document.getElementById("nightModeSwitch");
    if (!box) return;
    var fixed = sharedPage ? fixedMode != null : (typeof features2 === "number") && ((features2 & 0x00300000) != 0);
    box.style.display = (document.getElementById("theme-added") && !fixed) ? "" : "none";
    box.querySelectorAll("button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.value === getNightMode())); });
  }

  // Called by the buttons of the switch.
  function selectNightMode(mode) {
    putstore("nightMode", mode);
    applyNightMode();
  }

  if (modernPage) loadModernPage();

  return {
    sharedPage: sharedPage,
    normalizeTheme: normalizeTheme,
    getThemeHref: getThemeHref,
    isDarkBaseTheme: isDarkBaseTheme,
    applyTheme: applyTheme,
    applyAddedTheme: applyAddedTheme,
    applyNightMode: applyNightMode,
    showNightModeSwitch: showNightModeSwitch,
    styleAmtFrame: styleAmtFrame,
    selectNightMode: selectNightMode
  };
})();

// Load a saved added theme before the page is drawn
if (!MeshCentralTheme.sharedPage) MeshCentralTheme.applyAddedTheme(localStorage.getItem("theme"));

document.addEventListener("DOMContentLoaded", function () {

  // Load saved theme from local storage
  const savedTheme = localStorage.getItem("theme");
  if (savedTheme && !MeshCentralTheme.sharedPage) {
    MeshCentralTheme.applyTheme(savedTheme);
  }

  // The login page has no Select2 and no night mode of its own
  if (typeof $ === "undefined") {
    MeshCentralTheme.applyNightMode();
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", MeshCentralTheme.applyNightMode);
    return;
  }

  // Initialize Select2 on all select elements with the 'select2' class
  $(".select2").select2({
    theme: "bootstrap-5",
    width: $(this).data("width")
      ? $(this).data("width")
      : $(this).hasClass("w-100")
      ? "100%"
      : "style",
    placeholder: $(this).data("placeholder"),
  });
});
