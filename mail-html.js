// Rebuild message markup from an inert template with a static set of elements and properties.
const tags = new Set("a abbr article b blockquote br caption center code col colgroup dd del div dl dt em font footer h1 h2 h3 h4 h5 h6 header hr i img li main ol p pre s section small span strike strong sub sup table tbody td th thead tfoot tr u ul".split(" "));
const discard = new Set("applet area audio base button canvas embed form frame frameset head iframe input link map math meta noscript object picture script select source style svg template textarea track video".split(" "));
const properties = [
  "background-color", "border", "border-bottom", "border-collapse", "border-color", "border-left", "border-radius",
  "border-right", "border-spacing", "border-style", "border-top", "border-width", "color", "direction", "font-family",
  "font-size", "font-style", "font-weight", "height", "letter-spacing", "line-height", "list-style-type", "margin",
  "margin-bottom", "margin-left", "margin-right", "margin-top", "max-width", "padding", "padding-bottom", "padding-left",
  "padding-right", "padding-top", "text-align", "text-decoration", "vertical-align", "white-space", "width"
];
const readableStyles = `
  img { max-width: 100% !important; height: auto !important; }
  .mail-table-scroll { max-width: 100%; overflow-x: auto; overflow-wrap: normal; }
  .mail-table-scroll > table { max-width: none !important; }
  @media (max-width: 560px) {
    :where(article, blockquote, center, div, dl, footer, h1, h2, h3, h4, h5, h6, header, hr, main, ol, p, pre, section, span, ul):not(.mail-table-scroll *) {
      box-sizing: border-box;
      max-width: 100% !important;
      height: auto !important;
      margin-inline: 0 !important;
    }
    blockquote:not(.mail-table-scroll *) {
      max-width: calc(100% - 8px) !important;
      margin-inline: 8px 0 !important;
    }
    :where(:not(.mail-table-scroll, .mail-table-scroll *)) { white-space: normal !important; }
    pre, pre * { white-space: pre-wrap !important; }
    .mail-layout-table,
    .mail-layout-table > :is(thead, tbody, tfoot),
    .mail-layout-table > :is(thead, tbody, tfoot) > tr,
    .mail-layout-table > :is(thead, tbody, tfoot) > tr > :is(td, th) {
      display: block;
      box-sizing: border-box;
      width: 100% !important;
      max-width: 100% !important;
      height: auto !important;
      margin-inline: 0 !important;
    }
    .mail-layout-table > :is(thead, tbody, tfoot) > tr > :is(td, th) {
      padding-inline: min(10px, 3vw) !important;
    }
  }
`;

function safeLink(value) {
  try {
    const target = new URL(value);
    if (target.protocol === "https:" && !target.username && !target.password) return target.href;
  } catch {}
  return null;
}

function isLayoutTable(table) {
  const role = table.getAttribute("role")?.trim().toLowerCase();
  if (role === "presentation" || role === "none") return true;
  if (role === "table" || role === "grid" || table.caption || table.tHead || table.tFoot) return false;
  const rows = [...table.rows];
  if (rows.some(row => [...row.cells].some(cell => cell.localName === "th"))) return false;
  return rows.every(row => row.cells.length <= 1) || Boolean(table.querySelector("td table"));
}

function rebuild(html, { readable, tableLabel }) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const inert = template.content.ownerDocument;
  const clean = inert.createElement("div");
  let elements = 3500;

  function walk(parent, target, depth) {
    if (depth > 48) return;
    for (const node of parent.childNodes) {
      if (--elements < 0) return;
      if (node.nodeType === 3) {
        target.append(inert.createTextNode(node.data));
        continue;
      }
      if (node.nodeType !== 1 || node.namespaceURI !== "http://www.w3.org/1999/xhtml" || discard.has(node.localName)) continue;
      if (!tags.has(node.localName)) {
        walk(node, target, depth + 1);
        continue;
      }
      const item = inert.createElement(node.localName);
      if (node.localName === "a") {
        const link = safeLink(node.getAttribute("href"));
        if (link) {
          item.href = link;
          item.target = "_blank";
          item.rel = "noopener noreferrer";
          item.referrerPolicy = "no-referrer";
        }
      }
      if (node.localName === "img") {
        const src = node.getAttribute("src");
        const alt = node.getAttribute("alt")?.slice(0, 200) ?? "";
        if (!src || src.length > 33_000 || !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\r\n]+$/iu.test(src)) {
          if (alt) target.append(inert.createTextNode(alt));
          continue;
        }
        // Use a separate inert tree for sanitized nodes so assigning src cannot load from the extension page.
        item.setAttribute("src", src);
        item.alt = alt;
      }
      for (const key of ["dir", "lang", "align", "valign", "bgcolor", "width", "height", "colspan", "rowspan", "scope", "cellpadding", "cellspacing", "border", "color"]) {
        const value = node.getAttribute(key);
        if (value && value.length <= 40 && /^[\w\s#%.+-]+$/u.test(value)) item.setAttribute(key, value);
      }
      for (const property of properties) {
        const value = node.style.getPropertyValue(property);
        if (value && value.length <= 150 && !/[\\;{}@]/u.test(value) && !/\b(?:url|attr|var|image-set|expression)\s*\(/iu.test(value)) {
          item.style.setProperty(property, value);
        }
      }
      if (readable && node.localName === "table") {
        if (isLayoutTable(node)) {
          item.className = "mail-layout-table";
          item.setAttribute("role", "presentation");
          target.append(item);
        } else {
          const scroll = inert.createElement("div");
          scroll.className = "mail-table-scroll";
          scroll.tabIndex = 0;
          scroll.setAttribute("role", "region");
          scroll.setAttribute("aria-label", tableLabel);
          scroll.append(item);
          target.append(scroll);
        }
      } else target.append(item);
      walk(node, item, depth + 1);
    }
  }

  walk(template.content, clean, 0);
  return clean.innerHTML;
}

export function htmlMailFrame(html, title, { readable = true, tableLabel = "Table" } = {}) {
  const frame = document.createElement("iframe");
  frame.className = "mail-html-frame";
  frame.title = title;
  frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
  frame.referrerPolicy = "no-referrer";
  const content = rebuild(html, { readable, tableLabel });
  frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; form-action \'none\'; base-uri \'none\'">'
    + '<style>body{font:14px/1.5 system-ui,sans-serif;margin:10px;color:#19202f;background:#fff;overflow-wrap:anywhere}'
    + 'img,table{max-width:100%}pre{white-space:pre-wrap}a{color:#1455ac}'
    + (readable ? readableStyles : '') + '</style>'
    + '<body dir="auto">' + content + '</body>';
  return frame;
}
