/* Baltimore commercial-places map.
 * Loads places.geojson, renders clustered markers on a Leaflet map, and
 * populates the sidebar with business details when a marker is clicked.
 * Search + a three-level taxonomy filter (e.g. Food And Drink > Restaurant >
 * Asian Restaurant) rebuild the cluster layer in place. Neighborhood
 * boundaries (Baltimore NSAs) are drawn from neighborhoods.geojson and can be
 * multi-selected from the sidebar or by clicking them on the map. The same
 * filtered set drives a hexbin heat map, a sortable, paginated table view and
 * CSV/GeoJSON export.
 */
"use strict";

const BALTIMORE_CENTER = [39.2904, -76.6122];
// Extent of the Baltimore City NSA boundaries.
const CITY_BOUNDS = L.latLngBounds([39.19723, -76.71139], [39.372, -76.52967]);

// maxZoom is set here because the vector basemap doesn't supply one, and
// MarkerCluster needs it. Panning is held to a little past the city line.
const map = L.map("map", {
  preferCanvas: true,
  maxZoom: 19,
  maxBounds: CITY_BOUNDS.pad(0.25),
  maxBoundsViscosity: 1,
});

// Furthest zoom-out is the level where the whole city just fits, so it
// depends on the map's size and is recomputed when that changes.
function fitCityZoom() {
  // The map has no size while the Table tab is showing.
  if (!map.getSize().x) return;
  map.setMinZoom(map.getBoundsZoom(CITY_BOUNDS));
}
fitCityZoom();
map.fitBounds(CITY_BOUNDS);
map.on("resize", fitCityZoom);

// Basemap POI icons and bus stops duplicate and crowd our own place markers.
const HIDDEN_BASEMAP_LAYERS = ["poi_r1", "poi_r7", "poi_r20", "poi_transit"];

// OpenFreeMap "Bright" vector basemap, rendered by MapLibre GL inside Leaflet.
const basemap = L.maplibreGL({
  style: "https://tiles.openfreemap.org/styles/bright",
  attribution: '<a href="https://openfreemap.org/" target="_blank">OpenFreeMap</a> ' +
    '<a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> ' +
    'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
}).addTo(map);
basemap.getMaplibreMap().on("style.load", e => {
  for (const id of HIDDEN_BASEMAP_LAYERS) e.target.setLayoutProperty(id, "visibility", "none");
});

const cluster = L.markerClusterGroup({
  chunkedLoading: true,
  showCoverageOnHover: false,
  spiderfyOnMaxZoom: true,
  maxClusterRadius: 50,
});
map.addLayer(cluster);

const NSA_STYLE = { color: "#4b5563", weight: 1, opacity: 0.6, fillOpacity: 0 };
const NSA_SELECTED_STYLE = { color: "#a020f0", weight: 3, opacity: 1, fillColor: "#a020f0", fillOpacity: 0.15 };
// Filled with opacity 0 so clicks anywhere inside a neighborhood register.
const nsaLayer = L.geoJSON(null, { style: NSA_STYLE });
nsaLayer.addTo(map);
L.control.layers(null, { "Neighborhood boundaries": nsaLayer }, { collapsed: false }).addTo(map);

const detailEl = document.getElementById("detail");
const countEl = document.getElementById("count");
const searchEl = document.getElementById("search");
// One <select> per taxonomy level, matching category_l1..category_l3.
const LEVELS = [
  { prop: "category_l1", el: document.getElementById("category-l1"), all: "All categories" },
  { prop: "category_l2", el: document.getElementById("category-l2"), all: "All subcategories" },
  { prop: "category_l3", el: document.getElementById("category-l3"), all: "All sub-subcategories" },
];
const newnessEl = document.getElementById("newness-filter");
// Confidence slider works in 0-100; the data stores Overture's 0-1 score.
const confidenceEl = document.getElementById("confidence-filter");
const confidenceValueEl = document.getElementById("confidence-value");
const neighborhoodFilterEl = document.getElementById("neighborhood-filter");
const neighborhoodSummaryEl = document.getElementById("neighborhood-summary");
const neighborhoodSearchEl = document.getElementById("neighborhood-search");
const neighborhoodListEl = document.getElementById("neighborhood-list");
const neighborhoodClearEl = document.getElementById("neighborhood-clear");

// Red pin used when the "New this release" filter is active. Inline SVG so
// the front-end stays self-contained (no external image assets).
const NEW_ICON = L.divIcon({
  className: "new-marker",
  html: `<svg width="24" height="36" viewBox="0 0 24 36" xmlns="http://www.w3.org/2000/svg">
    <path d="M12 0C5.373 0 0 5.373 0 12c0 9 12 24 12 24s12-15 12-24c0-6.627-5.373-12-12-12z" fill="#dc2626" stroke="white" stroke-width="1.5"/>
    <circle cx="12" cy="12" r="4.5" fill="white"/>
  </svg>`,
  iconSize: [24, 36],
  iconAnchor: [12, 36],
  popupAnchor: [0, -36],
});

let allFeatures = [];
let filteredFeatures = [];
let activeMarker = null;
// Selected NSA names; empty means no neighborhood filter.
const selectedNeighborhoods = new Set();
// Boundary layer for each NSA, keyed by name.
const nsaLayersByName = new Map();
// Marker for each currently-filtered feature, keyed by Overture ID, so a
// table row can locate its pin.
let markersById = new Map();

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function prettyCategory(c) {
  if (!c) return "";
  return c.replace(/_/g, " ").replace(/\b\w/g, m => m.toUpperCase());
}

function row(label, value) {
  if (!value) return "";
  return `<dt>${label}</dt><dd>${value}</dd>`;
}

function linkify(url) {
  if (!url) return "";
  const safe = escapeHtml(url);
  return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${safe}</a>`;
}

function telLink(phone) {
  if (!phone) return "";
  const safe = escapeHtml(phone);
  const digits = phone.replace(/[^0-9+]/g, "");
  return `<a href="tel:${digits}">${safe}</a>`;
}

function mailLink(email) {
  if (!email) return "";
  const safe = escapeHtml(email);
  return `<a href="mailto:${safe}">${safe}</a>`;
}

function formatDate(s) {
  if (!s) return "";
  return String(s).slice(0, 10);
}

function categoryPath(props) {
  return LEVELS.map(l => props[l.prop]).filter(Boolean).map(prettyCategory).join(" › ");
}

function renderDetail(props) {
  detailEl.classList.remove("empty");
  const newBadge = props.is_new ? `<span class="new-badge">NEW</span>` : "";
  detailEl.innerHTML = `
    <h2>${escapeHtml(props.name ?? "(unnamed)")} ${newBadge}</h2>
    <span class="category">${escapeHtml(prettyCategory(props.category))}</span>
    <dl>
      ${row("Taxonomy", escapeHtml(categoryPath(props)))}
      ${row("Group", escapeHtml(prettyCategory(props.basic_category)))}
      ${row("Subtype", escapeHtml(prettyCategory(props.subtype)))}
      ${row("Brand", escapeHtml(props.brand))}
      ${row("Address", escapeHtml(props.address))}
      ${row("ZIP", escapeHtml(props.postcode))}
      ${row("Neighborhood", escapeHtml(props.neighborhood))}
      ${row("Phone", telLink(props.phone))}
      ${row("Email", mailLink(props.email))}
      ${row("Website", linkify(props.website))}
      ${row("Data source", escapeHtml(props.source_dataset))}
      ${row("Confidence", props.confidence == null ? "" : Math.round(props.confidence * 100))}
      ${row("First seen", escapeHtml(formatDate(props.first_seen_at)))}
      ${row("Overture ID", `<code>${escapeHtml(props.id)}</code>`)}
    </dl>
  `;
}

function clearDetail() {
  detailEl.classList.add("empty");
  detailEl.innerHTML = `<p class="hint">Click a pin to see business details.</p>`;
}

function makeMarker(feature, useRedPin) {
  const [lon, lat] = feature.geometry.coordinates;
  const opts = useRedPin ? { icon: NEW_ICON } : undefined;
  const m = L.marker([lat, lon], opts);
  m.featureProps = feature.properties;
  m.bindTooltip(feature.properties.name ?? "(unnamed)", { direction: "top", offset: [-15, -10] });
  m.on("click", () => {
    activeMarker = m;
    renderDetail(feature.properties);
  });
  return m;
}

function rebuildLayer(features, useRedPins) {
  cluster.clearLayers();
  const markers = features.map(f => makeMarker(f, useRedPins));
  markersById = new Map(markers.map(m => [m.featureProps.id, m]));
  cluster.addLayers(markers);
  countEl.textContent = `${features.length.toLocaleString()} places`;
}

function applyFilters() {
  const q = searchEl.value.trim().toLowerCase();
  const newness = newnessEl.value;
  const minConfidence = Number(confidenceEl.value);
  const filtered = allFeatures.filter(f => {
    const p = f.properties;
    if (newness === "new" && !p.is_new) return false;
    if (minConfidence > 0 && !(p.confidence * 100 >= minConfidence)) return false;
    if (!matchesCategory(p, LEVELS.length)) return false;
    if (selectedNeighborhoods.size && !selectedNeighborhoods.has(p.neighborhood)) return false;
    if (q) {
      const hay = `${p.name ?? ""} ${p.brand ?? ""} ${p.address ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  filteredFeatures = filtered;
  rebuildLayer(filtered, newness === "new");
  renderHexbins();
  renderNeighborhoodChart();
  tablePage = 0;
  renderTable();
}

// True if the feature matches the selected value at every level above `depth`.
function matchesCategory(p, depth) {
  for (let i = 0; i < depth; i++) {
    const v = LEVELS[i].el.value;
    if (v && p[LEVELS[i].prop] !== v) return false;
  }
  return true;
}

// Rebuild the options for level `i` from features matching the levels above
// it. A level is disabled until its parent has a value, or if no feature
// under that parent goes that deep.
function populateLevel(i) {
  const { prop, el, all } = LEVELS[i];
  el.innerHTML = "";
  el.appendChild(new Option(all, ""));
  if (i > 0 && !LEVELS[i - 1].el.value) {
    el.disabled = true;
    return;
  }
  const counts = new Map();
  for (const f of allFeatures) {
    const c = f.properties[prop];
    if (!c || !matchesCategory(f.properties, i)) continue;
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [c, n] of sorted) {
    el.appendChild(new Option(`${prettyCategory(c)} (${n.toLocaleString()})`, c));
  }
  el.disabled = counts.size === 0;
}

// Changing a level resets and repopulates every level below it.
function onCategoryChange(i) {
  for (let j = i + 1; j < LEVELS.length; j++) populateLevel(j);
  applyFilters();
}

// ---- Map / table view ------------------------------------------------------

const tableViewEl = document.getElementById("table-view");
const mapEl = document.getElementById("map");
const theadEl = document.querySelector("#places-table thead");
const tbodyEl = document.querySelector("#places-table tbody");
const pageInfoEl = document.getElementById("page-info");
const pagePrevEl = document.getElementById("page-prev");
const pageNextEl = document.getElementById("page-next");
const tabEls = document.querySelectorAll("#view-tabs [data-view]");

const PAGE_SIZE = 100;
// `value` is the raw sort key; `render` returns cell HTML (defaults to the
// escaped value).
const TABLE_COLUMNS = [
  { key: "name", label: "Name", value: p => (p.name ?? "").trim(),
    render: p => escapeHtml(p.name ?? "(unnamed)") + (p.is_new ? ` <span class="new-badge">NEW</span>` : "") },
  { key: "category", label: "Category", value: p => categoryPath(p) },
  { key: "address", label: "Address", value: p => p.address ?? "" },
  { key: "postcode", label: "ZIP", value: p => p.postcode ?? "" },
  { key: "neighborhood", label: "Neighborhood", value: p => p.neighborhood ?? "" },
  { key: "phone", label: "Phone", value: p => p.phone ?? "", render: p => telLink(p.phone) },
  { key: "website", label: "Website", value: p => p.website ?? "", render: p => linkify(p.website) },
  { key: "confidence", label: "Conf.", numeric: true,
    value: p => p.confidence ?? -1,
    render: p => p.confidence == null ? "" : String(Math.round(p.confidence * 100)) },
  { key: "first_seen_at", label: "First seen", value: p => p.first_seen_at ?? "" },
];

let currentView = "map";
let tablePage = 0;
let sortKey = "name";
let sortDir = 1;  // 1 ascending, -1 descending

function sortedFeatures() {
  const col = TABLE_COLUMNS.find(c => c.key === sortKey);
  const cmp = col.numeric
    ? (a, b) => a - b
    : (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });
  return [...filteredFeatures].sort((fa, fb) => {
    const a = col.value(fa.properties), b = col.value(fb.properties);
    // Empty strings sort last regardless of direction.
    if (!col.numeric && (a === "") !== (b === "")) return a === "" ? 1 : -1;
    return sortDir * cmp(a, b);
  });
}

function renderTableHead() {
  theadEl.innerHTML = `<tr>${TABLE_COLUMNS.map(c => {
    const arrow = c.key === sortKey ? (sortDir === 1 ? " ▲" : " ▼") : "";
    const aria = c.key === sortKey ? (sortDir === 1 ? "ascending" : "descending") : "none";
    return `<th data-key="${c.key}" aria-sort="${aria}"${c.numeric ? ' class="num"' : ""}>${c.label}${arrow}</th>`;
  }).join("")}<th></th></tr>`;
}

function renderTable() {
  if (currentView !== "table") return;
  renderTableHead();
  const rows = sortedFeatures();
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  tablePage = Math.min(tablePage, pages - 1);
  const start = tablePage * PAGE_SIZE;
  const pageRows = rows.slice(start, start + PAGE_SIZE);

  tbodyEl.innerHTML = pageRows.map(f => {
    const p = f.properties;
    const cells = TABLE_COLUMNS.map(c => {
      const html = c.render ? c.render(p) : escapeHtml(c.value(p));
      return `<td${c.numeric ? ' class="num"' : ""}>${html}</td>`;
    }).join("");
    return `<tr data-id="${escapeHtml(p.id)}">${cells}` +
      `<td><button type="button" class="locate">Map</button></td></tr>`;
  }).join("") || `<tr><td colspan="${TABLE_COLUMNS.length + 1}" class="hint">No places match the current filters.</td></tr>`;

  pageInfoEl.textContent = rows.length
    ? `${(start + 1).toLocaleString()}–${(start + pageRows.length).toLocaleString()} of ${rows.length.toLocaleString()}`
    : "0 places";
  pagePrevEl.disabled = tablePage === 0;
  pageNextEl.disabled = tablePage >= pages - 1;
}

// "map" and "heat" share the Leaflet map; they swap the pin clusters for the
// hexbin layer.
function setView(view) {
  currentView = view;
  tabEls.forEach(t => t.setAttribute("aria-selected", String(t.dataset.view === view)));
  mapEl.hidden = view === "table";
  tableViewEl.hidden = view !== "table";
  if (view === "heat") {
    map.removeLayer(cluster);
    hexLayer.addTo(map);
    hexHighlight.addTo(map);
    hexLegend.addTo(map);
    renderHexbins();
  } else {
    hexLayer.remove();
    hexHighlight.remove();
    hexLegend.remove();
    if (view === "map") map.addLayer(cluster);
  }
  if (view === "table") renderTable();
  else map.invalidateSize();
}

function locateOnMap(id) {
  const m = markersById.get(id);
  if (!m) return;
  setView("map");
  activeMarker = m;
  renderDetail(m.featureProps);
  cluster.zoomToShowLayer(m, () => m.openTooltip());
}

tabEls.forEach(t => t.addEventListener("click", () => setView(t.dataset.view)));
theadEl.addEventListener("click", e => {
  const th = e.target.closest("th[data-key]");
  if (!th) return;
  if (th.dataset.key === sortKey) sortDir = -sortDir;
  else { sortKey = th.dataset.key; sortDir = 1; }
  tablePage = 0;
  renderTable();
});
tbodyEl.addEventListener("click", e => {
  const tr = e.target.closest("tr[data-id]");
  if (!tr || e.target.closest("a")) return;
  if (e.target.closest(".locate")) { locateOnMap(tr.dataset.id); return; }
  tbodyEl.querySelector("tr.selected")?.classList.remove("selected");
  tr.classList.add("selected");
  renderDetail(markersById.get(tr.dataset.id).featureProps);
});
pagePrevEl.addEventListener("click", () => { tablePage--; renderTable(); tableViewEl.querySelector(".table-scroll").scrollTop = 0; });
pageNextEl.addEventListener("click", () => { tablePage++; renderTable(); tableViewEl.querySelector(".table-scroll").scrollTop = 0; });

// ---- Hexbin heat map --------------------------------------------------------

// Hex widths (flat side to flat side) offered in the legend, in metres.
const HEX_WIDTHS = [250, 500, 1000];
// ColorBrewer YlOrRd, light to dark.
const HEX_COLORS = ["#ffffb2", "#fed976", "#feb24c", "#fd8d3c", "#fc4e2a", "#e31a1c", "#b10026"];
// Web Mercator stretches distances by 1/cos(lat); scale the grid so hexes are
// their stated size on the ground around Baltimore.
const MERCATOR_SCALE = 1 / Math.cos(BALTIMORE_CENTER[0] * Math.PI / 180);
const SQRT3 = Math.sqrt(3);
const mercator = L.Projection.SphericalMercator;

// Below the boundaries (overlayPane is 400) so neighborhood clicks still work.
// Hexes are non-interactive; the hover readout is computed from the cursor.
map.createPane("hexbins").style.zIndex = 350;
const hexLayer = L.layerGroup();
const hexHighlight = L.polygon([], { pane: "hexbins", interactive: false, color: "#111", weight: 2, fill: false });
let hexWidth = 500;
// "q,r" axial key -> place count, for the current filtered set.
let hexCounts = new Map();
// Lower bound of each colour class, ascending, starting at 1.
let hexBreaks = [1];

function hexRadius() {
  return hexWidth / SQRT3 * MERCATOR_SCALE;
}

// Axial key of the pointy-top hex containing `latlng`.
function hexKey(latlng) {
  const size = hexRadius();
  const p = mercator.project(latlng);
  const fq = (SQRT3 / 3 * p.x - p.y / 3) / size;
  const fr = (2 / 3 * p.y) / size;
  const fs = -fq - fr;
  // Cube rounding: round all three, then fix the one that moved furthest.
  let q = Math.round(fq), r = Math.round(fr);
  const s = Math.round(fs);
  const dq = Math.abs(q - fq), dr = Math.abs(r - fr), ds = Math.abs(s - fs);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  return `${q},${r}`;
}

function hexCorners(key) {
  const [q, r] = key.split(",").map(Number);
  const size = hexRadius();
  const cx = size * SQRT3 * (q + r / 2), cy = size * 1.5 * r;
  const corners = [];
  for (let i = 0; i < 6; i++) {
    const a = Math.PI / 180 * (60 * i + 30);
    corners.push(mercator.unproject(L.point(cx + size * Math.cos(a), cy + size * Math.sin(a))));
  }
  return corners;
}

// Quantile breaks over non-empty hexes, so a few very dense downtown hexes
// don't push everything else into the lightest colour.
function computeBreaks(counts) {
  const sorted = [...counts].sort((a, b) => a - b);
  const breaks = [1];
  for (let i = 1; i < HEX_COLORS.length; i++) {
    const v = sorted[Math.floor(i / HEX_COLORS.length * sorted.length)];
    if (v > breaks.at(-1)) breaks.push(v);
  }
  return breaks;
}

// Spread however many classes there are across the full palette.
function classColor(i) {
  const n = hexBreaks.length;
  return HEX_COLORS[n === 1 ? HEX_COLORS.length - 1 : Math.round(i * (HEX_COLORS.length - 1) / (n - 1))];
}

function classOf(count) {
  let i = hexBreaks.length - 1;
  while (i > 0 && count < hexBreaks[i]) i--;
  return i;
}

const hexLegend = L.control({ position: "bottomright" });
hexLegend.onAdd = () => {
  const div = L.DomUtil.create("div", "hex-legend");
  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  const sizes = HEX_WIDTHS.map(w =>
    `<option value="${w}"${w === hexWidth ? " selected" : ""}>${w >= 1000 ? `${w / 1000} km` : `${w} m`}</option>`).join("");
  div.innerHTML = `
    <div class="head"><strong>Places per hex</strong><select aria-label="Hex size">${sizes}</select></div>
    <ul></ul>
    <div class="readout"></div>`;
  div.querySelector("select").addEventListener("change", e => {
    hexWidth = Number(e.target.value);
    hexHighlight.setLatLngs([]);
    renderHexbins();
  });
  return div;
};

function setHexReadout(text) {
  const el = hexLegend.getContainer()?.querySelector(".readout");
  if (el) el.textContent = text;
}

function renderHexLegend() {
  const ul = hexLegend.getContainer()?.querySelector("ul");
  if (!ul) return;
  ul.innerHTML = hexCounts.size ? hexBreaks.map((lo, i) => {
    const hi = hexBreaks[i + 1] - 1;
    const label = i === hexBreaks.length - 1 ? `${lo.toLocaleString()}+`
      : hi === lo ? lo.toLocaleString() : `${lo.toLocaleString()}–${hi.toLocaleString()}`;
    return `<li><span class="swatch" style="background:${classColor(i)}"></span>${label}</li>`;
  }).join("") : `<li class="hint">No places match the current filters.</li>`;
  setHexReadout("Hover a hex for its count");
}

function renderHexbins() {
  if (currentView !== "heat") return;
  hexCounts = new Map();
  for (const f of filteredFeatures) {
    const [lon, lat] = f.geometry.coordinates;
    const k = hexKey(L.latLng(lat, lon));
    hexCounts.set(k, (hexCounts.get(k) ?? 0) + 1);
  }
  hexBreaks = computeBreaks(hexCounts.values());
  hexLayer.clearLayers();
  for (const [k, n] of hexCounts) {
    hexLayer.addLayer(L.polygon(hexCorners(k), {
      pane: "hexbins", interactive: false,
      color: "#fff", weight: 0.5, fillColor: classColor(classOf(n)), fillOpacity: 0.75,
    }));
  }
  renderHexLegend();
}

map.on("mousemove", e => {
  if (currentView !== "heat") return;
  const k = hexKey(e.latlng);
  const n = hexCounts.get(k) ?? 0;
  hexHighlight.setLatLngs(hexCorners(k));
  setHexReadout(`${n.toLocaleString()} place${n === 1 ? "" : "s"} in this hex`);
});
map.on("mouseout", () => {
  if (currentView !== "heat") return;
  hexHighlight.setLatLngs([]);
  setHexReadout("Hover a hex for its count");
});

// ---- Export -----------------------------------------------------------------

const EXPORT_COLUMNS = [
  "id", "name", "category", "category_l1", "category_l2", "category_l3",
  "basic_category", "subtype", "brand", "address", "postcode", "neighborhood", "phone",
  "email", "website", "source_dataset", "confidence", "first_seen_at", "is_new",
];

// Quote every field, and neutralise values a spreadsheet would run as a
// formula. Phone numbers like "+1 410…" are left alone.
function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=@\t\r]/.test(s) || /^[+-][^0-9 (]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportBasename() {
  return `baltimore-places-${new Date().toISOString().slice(0, 10)}`;
}

function exportCsv() {
  const header = [...EXPORT_COLUMNS, "latitude", "longitude"];
  const lines = [header.map(csvCell).join(",")];
  for (const f of sortedFeatures()) {
    const p = f.properties;
    const [lon, lat] = f.geometry.coordinates;
    lines.push([...EXPORT_COLUMNS.map(k => k === "is_new" ? Boolean(p.is_new) : p[k]), lat, lon]
      .map(csvCell).join(","));
  }
  // BOM so Excel opens it as UTF-8.
  download(`${exportBasename()}.csv`, "\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8");
}

function exportGeojson() {
  const fc = { type: "FeatureCollection", features: sortedFeatures() };
  download(`${exportBasename()}.geojson`, JSON.stringify(fc), "application/geo+json");
}

document.getElementById("export-csv").addEventListener("click", exportCsv);
document.getElementById("export-geojson").addEventListener("click", exportGeojson);

// ---- Neighborhoods ----------------------------------------------------------

function populateNeighborhoods(fc) {
  nsaLayer.addData(fc);
  nsaLayer.eachLayer(layer => {
    const name = layer.feature.properties.name;
    nsaLayersByName.set(name, layer);
    layer.bindTooltip(name, { sticky: true, direction: "top", offset: [0, -8] });
    layer.on("click", () => toggleNeighborhood(name, false));
  });

  const counts = new Map();
  for (const f of allFeatures) {
    const n = f.properties.neighborhood;
    if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const names = [...nsaLayersByName.keys()].sort((a, b) => a.localeCompare(b));
  neighborhoodListEl.innerHTML = names.map(n => `
    <label data-name="${escapeHtml(n.toLowerCase())}">
      <input type="checkbox" value="${escapeHtml(n)}"/>
      <span class="name">${escapeHtml(n)}</span>
      <span class="n">${(counts.get(n) ?? 0).toLocaleString()}</span>
    </label>`).join("");
}

function renderNeighborhoodSelection() {
  for (const box of neighborhoodListEl.querySelectorAll("input")) {
    box.checked = selectedNeighborhoods.has(box.value);
  }
  for (const [name, layer] of nsaLayersByName) {
    const selected = selectedNeighborhoods.has(name);
    layer.setStyle(selected ? NSA_SELECTED_STYLE : NSA_STYLE);
    if (selected) layer.bringToFront();
  }
  const n = selectedNeighborhoods.size;
  neighborhoodSummaryEl.textContent = n === 0 ? "All" : n === 1 ? [...selectedNeighborhoods][0] : `${n} selected`;
  neighborhoodFilterEl.classList.toggle("active", n > 0);
}

// Zoom to the selection when it's changed from the sidebar; clicks on the map
// are already where the user is looking.
function onNeighborhoodsChanged(fit) {
  renderNeighborhoodSelection();
  applyFilters();
  if (fit && selectedNeighborhoods.size && currentView !== "table") {
    const bounds = L.latLngBounds([]);
    for (const name of selectedNeighborhoods) bounds.extend(nsaLayersByName.get(name).getBounds());
    map.fitBounds(bounds, { padding: [20, 20] });
  }
}

function toggleNeighborhood(name, fit) {
  if (selectedNeighborhoods.has(name)) selectedNeighborhoods.delete(name);
  else selectedNeighborhoods.add(name);
  onNeighborhoodsChanged(fit);
}

// ---- Neighborhood category chart -------------------------------------------

const chartEl = document.getElementById("nbhd-chart");
const chartTitleEl = document.getElementById("nbhd-chart-title");
const chartSubEl = document.getElementById("nbhd-chart-sub");
const chartBarsEl = document.getElementById("nbhd-chart-bars");
const CHART_TOP_N = 10;
const CHART_LEVEL_NOUNS = ["category", "subcategory", "sub-subcategory"];

// Bar chart of the filtered places in the selected neighborhoods, broken down
// by the taxonomy level below the deepest category chosen in the sidebar.
function renderNeighborhoodChart() {
  chartEl.hidden = selectedNeighborhoods.size === 0;
  if (chartEl.hidden) return;

  const firstUnset = LEVELS.findIndex(l => !l.el.value);
  const depth = firstUnset === -1 ? LEVELS.length - 1 : firstUnset;
  const prop = LEVELS[depth].prop;
  const counts = new Map();
  for (const f of filteredFeatures) {
    const c = f.properties[prop] ?? "";
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let bars = [...counts.entries()].map(([cat, n]) => ({ cat, n, label: cat ? prettyCategory(cat) : `(no ${CHART_LEVEL_NOUNS[depth]})` }))
    .sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  if (bars.length > CHART_TOP_N + 1) {
    const rest = bars.slice(CHART_TOP_N);
    bars = bars.slice(0, CHART_TOP_N);
    bars.push({ cat: "", n: rest.reduce((s, b) => s + b.n, 0), label: `Other (${rest.length} more)` });
  }

  const total = filteredFeatures.length;
  const max = Math.max(1, ...bars.map(b => b.n));
  const parent = depth > 0 ? LEVELS[depth - 1].el.value : "";
  chartTitleEl.textContent = `Places by ${CHART_LEVEL_NOUNS[depth]}`;
  chartSubEl.textContent = `${total.toLocaleString()} in ${neighborhoodSummaryEl.textContent}` +
    (parent ? ` · ${prettyCategory(parent)}` : "");
  chartBarsEl.innerHTML = bars.length ? bars.map(b => {
    const pct = Math.round(b.n / total * 100);
    // Only real categories at a level that isn't already chosen can drill down.
    const clickable = b.cat && firstUnset !== -1;
    return `<li><button type="button" data-cat="${escapeHtml(b.cat)}"${clickable ? "" : " disabled"}
        title="${escapeHtml(b.label)}: ${b.n.toLocaleString()} places (${pct}%)">
      <span class="label">${escapeHtml(b.label)}</span>
      <span class="track"><span class="bar" style="width:${(b.n / max * 100).toFixed(1)}%"></span></span>
      <span class="value">${b.n.toLocaleString()}</span>
    </button></li>`;
  }).join("") : `<li class="hint">No places match the current filters.</li>`;
}

chartBarsEl.addEventListener("click", e => {
  const btn = e.target.closest("button[data-cat]:not(:disabled)");
  if (!btn) return;
  const depth = LEVELS.findIndex(l => !l.el.value);
  LEVELS[depth].el.value = btn.dataset.cat;
  onCategoryChange(depth);
});

neighborhoodListEl.addEventListener("change", e => {
  if (e.target.matches("input[type=checkbox]")) toggleNeighborhood(e.target.value, true);
});
neighborhoodSearchEl.addEventListener("input", () => {
  const q = neighborhoodSearchEl.value.trim().toLowerCase();
  for (const label of neighborhoodListEl.children) {
    label.hidden = q !== "" && !label.dataset.name.includes(q);
  }
});
neighborhoodClearEl.addEventListener("click", () => {
  selectedNeighborhoods.clear();
  onNeighborhoodsChanged(false);
});

let searchTimer = null;
searchEl.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applyFilters, 200);
});
LEVELS.forEach((l, i) => l.el.addEventListener("change", () => onCategoryChange(i)));
newnessEl.addEventListener("change", applyFilters);
// Update the label live while dragging; rebuild markers only on release.
confidenceEl.addEventListener("input", () => {
  confidenceValueEl.textContent = confidenceEl.value;
});
confidenceEl.addEventListener("change", applyFilters);

async function init() {
  try {
    const [placesResp, nsaResp] = await Promise.all([fetch("places.geojson"), fetch("neighborhoods.geojson")]);
    if (!placesResp.ok) throw new Error(`HTTP ${placesResp.status}`);
    const fc = await placesResp.json();
    allFeatures = fc.features ?? [];
    LEVELS.forEach((_, i) => populateLevel(i));
    // The map still works without boundaries; just drop the filter.
    if (nsaResp.ok) populateNeighborhoods(await nsaResp.json());
    else neighborhoodFilterEl.hidden = true;
    applyFilters();
    clearDetail();
  } catch (err) {
    countEl.textContent = "failed to load";
    detailEl.classList.add("empty");
    detailEl.innerHTML = `<p class="hint">Could not load places.geojson — run <code>python src/export_geojson.py</code> first. (${escapeHtml(err.message)})</p>`;
    console.error(err);
  }
}

init();
