// Shared motion helpers: word-split reveals, scroll reveals, number tweening.
export function splitWords(root = document) {
  root.querySelectorAll(".split:not([data-split])").forEach((el) => {
    el.dataset.split = 1;
    let i = 0;
    const walk = (node) => {
      [...node.childNodes].forEach((n) => {
        if (n.nodeType === 3) {
          const frag = document.createDocumentFragment();
          n.textContent.split(/(\s+)/).forEach((t) => {
            if (!t) return;
            if (/^\s+$/.test(t)) { frag.append(t); return; }
            const w = document.createElement("span"); w.className = "w";
            const s = document.createElement("span"); s.textContent = t; s.style.transitionDelay = `${i++ * 0.06}s`;
            w.append(s); frag.append(w);
          });
          n.replaceWith(frag);
        } else if (n.nodeType === 1) walk(n);
      });
    };
    walk(el);
  });
}

export function reveal(root = document) {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { threshold: 0.15, rootMargin: "0px 0px -6% 0px" });
  root.querySelectorAll("[data-reveal], .split").forEach((el) => io.observe(el));
}

const tweens = new WeakMap();
/** Animate a number inside el from its last value to v, formatted by fmt. */
export function tween(el, v, fmt, ms = 700) {
  if (!el) return;
  const prev = tweens.get(el);
  const from = prev?.to ?? v;
  if (prev?.raf) cancelAnimationFrame(prev.raf);
  if (!isFinite(v) || from === v || matchMedia("(prefers-reduced-motion: reduce)").matches) { el.textContent = fmt(v); tweens.set(el, { to: v }); return; }
  const t0 = performance.now(), st = { to: v };
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (v - from) * e);
    if (k < 1) st.raf = requestAnimationFrame(step);
  };
  st.raf = requestAnimationFrame(step); tweens.set(el, st);
  if (v !== from) { el.classList.remove("flash-up", "flash-down"); void el.offsetWidth; el.classList.add(v > from ? "flash-up" : "flash-down"); }
}

/** Drifting ice motes on a canvas. A few are ember. */
export function motes(canvas, { count = 70, ember = 0.06 } = {}) {
  const g = canvas.getContext("2d"); let W, H, dpr, ps = [], mx = 0, my = 0;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const size = () => { dpr = Math.min(2, devicePixelRatio || 1); W = canvas.clientWidth; H = canvas.clientHeight; canvas.width = W * dpr; canvas.height = H * dpr; g.setTransform(dpr, 0, 0, dpr, 0, 0); };
  const spawn = (y) => ({ x: Math.random() * W, y: y ?? Math.random() * H, z: 0.3 + Math.random() * 0.9, r: 0.4 + Math.random() * 1.6, vy: 0.08 + Math.random() * 0.35, ph: Math.random() * 6.28, e: Math.random() < ember });
  size(); ps = Array.from({ length: count }, () => spawn());
  addEventListener("resize", size);
  addEventListener("pointermove", (e) => { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; });
  let t = 0;
  const frame = () => {
    t += 0.016; g.clearRect(0, 0, W, H);
    for (const p of ps) {
      if (!reduce) { p.y -= p.vy * p.z; p.x += Math.sin(t * 0.6 + p.ph) * 0.12 * p.z; }
      if (p.y < -10) Object.assign(p, spawn(H + 10));
      const x = p.x + mx * 30 * p.z, y = p.y + my * 20 * p.z;
      const a = (0.25 + 0.55 * (Math.sin(t * 1.3 + p.ph) * 0.5 + 0.5)) * p.z;
      g.beginPath(); g.arc(x, y, p.r * p.z, 0, 6.283);
      g.fillStyle = p.e ? `rgba(255,120,60,${a})` : `rgba(225,240,248,${a * 0.8})`;
      g.shadowColor = p.e ? "rgba(255,106,43,.9)" : "rgba(200,230,245,.6)"; g.shadowBlur = p.e ? 10 : 6;
      g.fill();
    }
    if (!reduce) requestAnimationFrame(frame);
  };
  frame();
}
