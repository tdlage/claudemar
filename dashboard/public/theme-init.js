(function () {
  var theme = "bridge";
  try {
    var stored = localStorage.getItem("claudemar_theme");
    if (stored === "paper" || stored === "bridge") theme = stored;
    else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) theme = "paper";
  } catch (error) {
    theme = "bridge";
  }
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "paper" ? "#faf7f4" : "#15181e");
})();
