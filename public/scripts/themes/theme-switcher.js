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

  // Build the Bootswatch stylesheet URL for a normalized theme key.
  function getThemeHref(theme) {
    var normalizedTheme = normalizeTheme(theme);
    if (addedThemes[normalizedTheme]) normalizedTheme = "default";
    var safeTheme = (normalizedTheme != "default") ? encodeURIComponent(normalizedTheme) : encodeURIComponent("..");
    return "styles/themes/" + safeTheme + "/bootstrap-min.css";
  }

  // Identify Bootswatch themes whose base palette is dark even before night mode.
  function isDarkBaseTheme(theme) {
    return darkBaseThemes[normalizeTheme(theme)] === true;
  }

  // Apply the selected theme stylesheet to the active page.
  function applyTheme(theme) {
    var themeStylesheet = document.getElementById("theme-stylesheet");
    if (themeStylesheet) themeStylesheet.href = getThemeHref(theme);
    applyAddedTheme(theme);
  }

  // Load or remove the stylesheet of an added theme. It goes before custom.css, so that still has the last word.
  function applyAddedTheme(theme) {
    var link = document.getElementById("theme-added"), href = addedThemes[normalizeTheme(theme)];
    if (href && !link) {
      var after = document.querySelector('link[href*="select2-bootstrap"], link[href$="styles/style.css"]');
      if (!after) return;
      link = document.createElement("link");
      link.id = "theme-added";
      link.rel = "stylesheet";
      link.href = href;
      link.onload = applyChartColors;
      after.parentNode.insertBefore(link, after.nextSibling);
    } else if (!href && link) {
      link.remove();
    }
    showNightModeSwitch();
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

  // Night mode setting: "0" follows the system, "1" is dark, "2" is light.
  function getNightMode() {
    return localStorage.getItem("nightMode") || "0";
  }

  // The main page has its own setNightMode(). The login page only needs the attribute the themes look at.
  function applyNightMode() {
    if (typeof setNightMode === "function") {
      setNightMode();
    } else if (document.getElementById("theme-added")) {
      var dark = (getNightMode() == "1") || ((getNightMode() == "0") && window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.setAttribute("data-bs-theme", dark ? "dark" : "light");
    }
    showNightModeSwitch();
  }

  // The light, system or dark buttons, for the themes that style them, unless the server fixes the mode.
  function showNightModeSwitch() {
    applyChartColors();
    var box = document.getElementById("nightModeSwitch");
    if (!box) return;
    var fixed = (typeof features2 === "number") && ((features2 & 0x00300000) != 0);
    box.style.display = (document.getElementById("theme-added") && !fixed) ? "" : "none";
    box.querySelectorAll("button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.value === getNightMode())); });
  }

  // Called by the buttons of the switch.
  function selectNightMode(mode) {
    putstore("nightMode", mode);
    applyNightMode();
  }

  return {
    normalizeTheme: normalizeTheme,
    getThemeHref: getThemeHref,
    isDarkBaseTheme: isDarkBaseTheme,
    applyTheme: applyTheme,
    applyAddedTheme: applyAddedTheme,
    applyNightMode: applyNightMode,
    showNightModeSwitch: showNightModeSwitch,
    selectNightMode: selectNightMode
  };
})();

// Load a saved added theme before the page is drawn
MeshCentralTheme.applyAddedTheme(localStorage.getItem("theme"));

document.addEventListener("DOMContentLoaded", function () {

  // Load saved theme from local storage
  const savedTheme = localStorage.getItem("theme");
  if (savedTheme) {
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
