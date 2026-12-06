/**
 * Admin analytics charts (Chart.js). One data hue (validated blue, light/dark
 * steps), hairline grid, 2px line, bars <= 24px with 4px rounded ends, a
 * crosshair tooltip on the time series, per-bar tooltips. Colours come from
 * CSS custom properties, so a theme switch just redraws.
 */
(function () {
  if (typeof Chart === "undefined") return;
  var el = document.getElementById("analytics-data");
  if (!el) return;
  var data = JSON.parse(el.textContent);
  var MONTHS = ["yan", "fev", "mar", "apr", "may", "iyn", "iyl", "avg", "sen", "okt", "noy", "dek"];
  var shortDay = function (s) { var p = s.split("-"); return Number(p[2]) + "-" + MONTHS[Number(p[1]) - 1]; };
  var money = function (n) { var v = Math.round(n * 100) / 100; return "$" + (v % 1 ? v.toFixed(2) : v.toLocaleString("en-US")); };
  var css = function (name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); };
  var charts = [];

  // Crosshair: a hairline under the cursor on the time-series charts
  var crosshair = {
    id: "crosshair",
    afterDatasetsDraw: function (chart) {
      var active = chart.tooltip && chart.tooltip.getActiveElements();
      if (!active || !active.length || chart.config.options.indexAxis === "y") return;
      var x = active[0].element.x, area = chart.chartArea, ctx = chart.ctx;
      ctx.save();
      ctx.strokeStyle = css("--viz-axis");
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, area.top);
      ctx.lineTo(x, area.bottom);
      ctx.stroke();
      ctx.restore();
    },
  };

  function base(valueFormat, horizontal) {
    var ink = css("--viz-muted"), grid = css("--viz-grid");
    var valueAxis = {
      beginAtZero: true,
      grid: { color: grid, drawTicks: false },
      border: { display: false },
      ticks: { color: ink, padding: 8, maxTicksLimit: 5, callback: function (v) { return valueFormat(v); } },
    };
    var catAxis = {
      grid: { display: false },
      border: { color: css("--viz-axis") },
      ticks: { color: horizontal ? css("--viz-ink") : ink, autoSkip: true, maxRotation: 0, padding: 6 },
    };
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 300 },
      // a resize (phone rotation, window drag) redraws at once instead of morphing from the old size
      transitions: { resize: { animation: { duration: 0 } } },
      indexAxis: horizontal ? "y" : "x",
      interaction: { mode: "index", intersect: false, axis: horizontal ? "y" : "x" },
      layout: { padding: { right: horizontal ? 64 : 8 } },
      plugins: {
        legend: { display: false }, // one series per chart: the title names it
        tooltip: {
          backgroundColor: css("--viz-tip-bg"),
          titleColor: css("--viz-tip-ink"),
          bodyColor: css("--viz-tip-ink"),
          borderColor: css("--viz-grid"),
          borderWidth: 1,
          padding: 10,
          displayColors: false,
          callbacks: { label: function (c) { return valueFormat(c.parsed[horizontal ? "x" : "y"]); } },
        },
      },
      scales: horizontal ? { x: valueAxis, y: catAxis } : { x: catAxis, y: valueAxis },
    };
  }

  /** Value at the tip of each horizontal bar (text ink, never the bar colour) */
  var tipLabels = {
    id: "tipLabels",
    afterDatasetsDraw: function (chart, args, opts) {
      if (chart.config.options.indexAxis !== "y") return;
      var ctx = chart.ctx;
      ctx.save();
      ctx.fillStyle = css("--viz-ink2");
      ctx.font = "600 12px Manrope, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      chart.getDatasetMeta(0).data.forEach(function (bar, i) {
        ctx.fillText(opts.format(chart.data.datasets[0].data[i]), bar.x + 6, bar.y);
      });
      ctx.restore();
    },
  };

  function draw() {
    charts.forEach(function (c) { c.destroy(); });
    charts = [];
    Chart.defaults.font.family = "Manrope, system-ui, sans-serif";
    Chart.defaults.font.size = 12;
    var hue = css("--viz-1"), wash = css("--viz-1-wash"), surface = css("--surface");
    var labels = data.daily.map(function (d) { return shortDay(d.day); });

    // monotone interpolation: smooth, but the curve never passes a value that didn't happen
    var rev = document.getElementById("chart-revenue");
    if (rev) {
      charts.push(new Chart(rev, {
        type: "line",
        data: { labels: labels, datasets: [{ data: data.daily.map(function (d) { return d.revenue; }), borderColor: hue, backgroundColor: wash, fill: "origin", borderWidth: 2, cubicInterpolationMode: "monotone", borderJoinStyle: "round", borderCapStyle: "round", pointRadius: 0, pointHoverRadius: 5, pointHoverBorderWidth: 2, pointHoverBorderColor: surface, pointHoverBackgroundColor: hue, pointHitRadius: 12 }] },
        options: base(money, false),
        plugins: [crosshair],
      }));
    }

    var ord = document.getElementById("chart-orders");
    if (ord) {
      charts.push(new Chart(ord, {
        type: "bar",
        data: { labels: labels, datasets: [{ data: data.daily.map(function (d) { return d.placed; }), backgroundColor: hue, hoverBackgroundColor: hue, maxBarThickness: 24, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: "start", categoryPercentage: 0.8, barPercentage: 0.9 }] },
        options: base(function (v) { return Number.isInteger(v) ? String(v) : ""; }, false),
        plugins: [crosshair],
      }));
    }

    function ranked(id, rows, labelOf) {
      var canvas = document.getElementById(id);
      if (!canvas) return;
      var opts = base(money, true);
      opts.plugins.tipLabels = { format: money };
      opts.plugins.tooltip.callbacks.label = function (c) { var r = rows[c.dataIndex]; return money(r.revenue) + " · " + r.copies + " dona"; };
      // names are shortened to fit: ~14 characters on a phone, 26 on a wide screen (full name in the tooltip/table)
      opts.scales.y.ticks.callback = function (v, i) { var max = this.chart.width < 420 ? 14 : 26; var s = labelOf(rows[i]); return s.length > max ? s.slice(0, max - 1) + "…" : s; };
      opts.plugins.tooltip.callbacks.title = function (items) { return labelOf(rows[items[0].dataIndex]); };
      charts.push(new Chart(canvas, {
        type: "bar",
        data: { labels: rows.map(labelOf), datasets: [{ data: rows.map(function (r) { return r.revenue; }), backgroundColor: hue, hoverBackgroundColor: hue, maxBarThickness: 20, borderRadius: { topRight: 4, bottomRight: 4 }, borderSkipped: "start" }] },
        options: opts,
        plugins: [tipLabels],
      }));
    }
    ranked("chart-books", data.topBooks, function (b) { return b.name; });
    ranked("chart-genres", data.genres, function (g) { return g.label; });
  }

  draw();
  // the admin "Rejim" toggle sets data-theme on <html>: redraw with the other mode's colours
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
})();
