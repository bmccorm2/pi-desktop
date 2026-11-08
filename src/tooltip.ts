// Styled replacement for native title tooltips: on hover, an element's title moves to data-tip
// (suppressing the OS tooltip) and is shown in a themed bubble below it after a short delay.
const tip = document.createElement("div");
tip.className = "tooltip";
document.body.append(tip);

let timer: number | undefined;
let target: HTMLElement | undefined;

function hide() {
  clearTimeout(timer);
  target = undefined;
  tip.classList.remove("show");
}

function show(t: HTMLElement) {
  const text = t.dataset.tip;
  if (!text || !t.isConnected) return;
  tip.textContent = text;
  const r = t.getBoundingClientRect();
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  let top = r.bottom + 6;
  if (top + h > innerHeight - 4) top = r.top - h - 6;
  const left = Math.min(Math.max(4, r.left + r.width / 2 - w / 2), innerWidth - w - 4);
  tip.style.transform = `translate(${left}px, ${top}px)`;
  tip.classList.add("show");
}

document.addEventListener("mouseover", (e) => {
  const t = (e.target as Element).closest<HTMLElement>("[title], [data-tip]");
  if (t === target) return;
  hide();
  if (!t) return;
  if (t.hasAttribute("title")) {
    t.dataset.tip = t.title; // re-read each hover: code may have updated title since
    t.removeAttribute("title");
  }
  target = t;
  timer = setTimeout(() => show(t), 500);
});
document.addEventListener("mousedown", hide, true);
document.addEventListener("scroll", hide, true);
window.addEventListener("blur", hide);
