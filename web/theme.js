(() => {
  let theme = "dark";
  try {
    theme = localStorage.getItem("converso-theme") || "dark";
  } catch {}
  document.documentElement.dataset.theme =
    theme === "system"
      ? matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;
})();
