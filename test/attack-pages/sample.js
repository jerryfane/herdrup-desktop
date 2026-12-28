(function () {
  var count = 0;
  var valueEl = document.getElementById("value");
  var incBtn = document.getElementById("inc");
  var add5Btn = document.getElementById("add5");
  function render() {
    if (valueEl) valueEl.textContent = String(count);
    document.documentElement.dataset.sampleCount = String(count);
  }
  if (incBtn) {
    incBtn.addEventListener("click", function () {
      count += 1;
      render();
    });
  }
  if (add5Btn) {
    add5Btn.addEventListener("click", function () {
      count += 5;
      render();
    });
  }
  document.documentElement.dataset.sampleReady = "1";
  render();
})();
