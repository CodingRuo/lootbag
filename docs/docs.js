const root = document.documentElement;
const chapters = document.querySelector("#chapters");
const query = document.querySelector("#query");
const menu = document.querySelector("#menu");
const outline = document.querySelector("#outline");
const pager = document.querySelector("#pager");
const topics = [...document.querySelectorAll("main section")];
const languageButtons = document.querySelectorAll("[data-lang]");
const mobile = matchMedia("(max-width: 800px)");
const requested = new URLSearchParams(location.search).get("lang");
let lang = /^de\b/i.test(navigator.language) ? "de" : "en";
try {
  const saved = localStorage.getItem("lootbag-lang");
  if (saved === "de" || saved === "en") lang = saved;
} catch {
  // A private window may only allow the language in the URL.
}
if (requested === "de" || requested === "en") lang = requested;

const label = (de, en) => lang === "de" ? de : en;
const article = topic => topic.querySelector('article[lang="' + lang + '"]');
const title = topic => article(topic).querySelector("h1").textContent;

function link(id, text) {
  const a = document.createElement("a");
  a.href = "#" + id;
  a.textContent = text;
  return a;
}

function menuOpen(open) {
  menu.setAttribute("aria-expanded", String(open));
  chapters.classList.toggle("open", open);
}

function filterChapters() {
  const search = query.value.toLowerCase().trim();
  chapters.replaceChildren();

  function group(name, matches) {
    if (!matches.length) return;
    const heading = document.createElement("strong");
    heading.textContent = name;
    chapters.append(heading);
    for (const topic of matches) {
      const a = link(topic.id, title(topic));
      if (!topic.hidden) a.setAttribute("aria-current", "page");
      chapters.append(a);
    }
  }
  if (search) {
    const words = search.split(/\s+/);
    const matches = text => words.every(word => text.toLowerCase().includes(word));
    const titles = topics.filter(topic => matches(title(topic)));
    const text = topics.filter(topic => !titles.includes(topic) && matches(article(topic).textContent));
    group(label("Kapitel", "Chapters"), titles);
    group(label("Im Text", "In the text"), text);
    if (!chapters.childElementCount) {
      chapters.textContent = label("Kein Treffer. Versuche ein anderes Wort.", "No results. Try another word.");
    }
  } else {
    for (const category of document.querySelectorAll("main > [data-de]")) {
      group(category.dataset[lang], category.children);
    }
  }
  chapters.scrollTop = 0;
}

function showTopic() {
  const [id, part] = location.hash.slice(1).split("-");
  const current = topics.find(topic => topic.id === id) || topics[0];
  const index = topics.indexOf(current);
  for (const topic of topics) topic.hidden = topic !== current;
  const page = article(current);
  document.title = title(current) + label(" · Lootbag Handbuch", " · Lootbag Docs");

  query.value = "";
  filterChapters();
  menuOpen(false);
  const active = chapters.querySelector("[aria-current]");
  if (!mobile.matches && active.offsetTop + active.offsetHeight > chapters.clientHeight) {
    chapters.scrollTop = active.offsetTop - chapters.clientHeight / 2;
  }

  const heading = document.createElement("strong");
  heading.textContent = label("Auf dieser Seite", "On this page");
  outline.replaceChildren(heading);
  const headings = [...page.querySelectorAll("h2")];
  headings.forEach((h, i) => {
    h.id = current.id + "-" + (i + 1);
    const a = link(h.id, h.textContent);
    if (location.hash === a.hash) a.setAttribute("aria-current", "location");
    outline.append(a);
  });

  pager.replaceChildren();
  const previous = topics[index - 1];
  const next = topics[index + 1];
  if (previous) pager.append(link(previous.id, "← " + title(previous)));
  if (next) {
    const a = link(next.id, title(next) + " →");
    a.rel = "next";
    pager.append(a);
  }

  const target = headings[Number(part) - 1] || page.querySelector("h1");
  target.tabIndex = -1;
  if (location.hash) target.focus({preventScroll: true});
  if (target.tagName === "H2") target.scrollIntoView();
  else window.scrollTo(0, 0);
}

function setLanguage() {
  root.lang = lang;
  for (const h of document.querySelectorAll("article h2[id]")) h.removeAttribute("id");
  for (const button of languageButtons) button.setAttribute("aria-pressed", String(button.dataset.lang === lang));
  query.placeholder = label("Handbuch durchsuchen", "Search the docs");
  query.setAttribute("aria-label", query.placeholder);
  chapters.setAttribute("aria-label", label("Kapitel", "Chapters"));
  outline.setAttribute("aria-label", label("Auf dieser Seite", "On this page"));
  pager.setAttribute("aria-label", label("Kapitel wechseln", "Chapter navigation"));
  document.querySelector('meta[name="description"]').content = label(
    "Lootbag einrichten, Game-Assets finden und mit Godot, Unity und Unreal verwenden. Mit Anleitungen für S3 und Geräte-Sync.",
    "Set up Lootbag, find game assets and use them in Godot, Unity and Unreal. Includes S3 and device sync guides."
  );
  showTopic();
}

for (const button of languageButtons) {
  button.addEventListener("click", () => {
    lang = button.dataset.lang;
    const url = new URL(location.href);
    url.searchParams.set("lang", lang);
    history.replaceState(null, "", url);
    try {
      localStorage.setItem("lootbag-lang", lang);
    } catch {
      // The URL still keeps this choice when storage is disabled.
    }
    setLanguage();
  });
}

menu.addEventListener("click", () => menuOpen(!chapters.classList.contains("open")));
query.addEventListener("focus", () => menuOpen(mobile.matches));
query.addEventListener("input", () => {
  menuOpen(mobile.matches);
  filterChapters();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && (event.target === query || query.value || chapters.classList.contains("open"))) {
    query.value = "";
    filterChapters();
    menuOpen(false);
    if (mobile.matches) menu.focus();
    else query.blur();
  } else if (event.target === query && event.key === "Enter" && query.value.trim()) {
    chapters.querySelector("a")?.click();
  } else if (event.target === query && event.key === "ArrowDown") {
    event.preventDefault();
    chapters.querySelector("a")?.focus();
  } else if (event.target !== query && (event.key === "/" || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k"))) {
    event.preventDefault();
    query.select();
  }
});
chapters.addEventListener("click", event => {
  if (event.target.hash === location.hash) showTopic();
});
window.addEventListener("hashchange", () => {
  if (location.hash !== "#content") showTopic();
});
setLanguage();
