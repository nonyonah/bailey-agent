/**
 * The MCP Apps view: the cards an agent shows for Bailey's results.
 *
 * MCP Apps (SEP-1865) lets a tool point at a `ui://` HTML resource the host
 * renders in a sandboxed iframe. The tool still returns its text for the model;
 * the view gets the same result as structured data and can call tools back
 * through the host. One view serves every tool: search results become cards
 * with the product image and link, a card opens the product with its variants
 * and quantity, adding to the cart quotes it, and paying opens the approval
 * link — for every store Bailey supports.
 */
export const BAILEY_UI_URI = 'ui://bailey/shop.html';
export const BAILEY_UI_MIME = 'text/html;profile=mcp-app';

/**
 * Where product images may come from. The host builds its CSP from this list;
 * an image from a host not named here is blocked and the card shows its
 * placeholder instead.
 */
export const BAILEY_UI_CSP = {
  resourceDomains: [
    'https://*.jumia.com.ng',
    'https://*.jumia.com',
    'https://*.konga.com',
    'https://*.chowdeck.com',
    'https://*.chowdeck.ng',
    'https://*.supermart.ng',
    'https://*.media-amazon.com',
    'https://*.ssl-images-amazon.com',
    'https://*.images-amazon.com',
    'https://*.walmartimages.com',
    'https://*.scene7.com',
    'https://*.bbystatic.com',
    'https://*.target.com',
    'https://*.bestbuy.com',
    'https://*.ebayimg.com',
    'https://*.etsystatic.com',
    'https://*.shopifycdn.com',
    'https://*.cloudinary.com',
    'https://*.imgix.net',
    'https://*.googleusercontent.com',
  ],
};

/** The tools whose results render as cards in the view. */
export const BAILEY_UI_TOOLS: ReadonlySet<string> = new Set([
  'search',
  'item',
  'quote',
  'buy',
  'status',
  'pay_with_vault',
  'pay_card',
  'observe_order',
  'place_order',
  'place_transfer',
  'cancel_order',
  'repeat_grant',
  'store_quote',
  'store_buy',
  'store_checkout',
  'store_shipping',
  'store_resolve',
  'list_stocks',
  'buy_stock',
  'stock_portfolio',
  'stock_activity',
  'vault_link',
  'vault_status',
  'identity',
  'passkey_link',
  'store_login',
  'store_connect',
]);

export const BAILEY_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bailey</title>
<style>
  :root {
    --b-bg: var(--color-background-primary, #ffffff);
    --b-bg-2: var(--color-background-secondary, #f4f4f6);
    --b-bg-3: var(--color-background-tertiary, #ececf0);
    --b-fg: var(--color-text-primary, #14141a);
    --b-fg-2: var(--color-text-secondary, #5c5c68);
    --b-fg-3: var(--color-text-tertiary, #8a8a96);
    --b-border: var(--color-border-primary, #e3e3ea);
    --b-border-2: var(--color-border-secondary, #d0d0da);
    --b-accent: #0e7a4b;
    --b-accent-2: #0b6a41;
    --b-accent-fg: #ffffff;
    --b-danger: var(--color-text-danger, #b42318);
    --b-warn: #9a6700;
    --b-radius: var(--border-radius-md, 12px);
    --b-radius-sm: var(--border-radius-sm, 8px);
    --b-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: var(--b-bg);
    color: var(--b-fg);
    font-family: var(--b-font);
    font-size: 14px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  #app { padding: 12px; }
  .muted { color: var(--b-fg-2); }
  .tiny { font-size: 12px; color: var(--b-fg-3); }
  .row { display: flex; align-items: center; gap: 8px; }
  .row.between { justify-content: space-between; }
  .row.wrap { flex-wrap: wrap; }
  .grow { flex: 1 1 auto; min-width: 0; }
  .stack { display: flex; flex-direction: column; gap: 10px; }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 10px;
  }
  .card {
    background: var(--b-bg);
    border: 1px solid var(--b-border);
    border-radius: var(--b-radius);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    cursor: pointer;
    transition: border-color .15s ease, box-shadow .15s ease, transform .15s ease;
    text-align: left;
    padding: 0;
    color: inherit;
    font: inherit;
  }
  .card:hover { border-color: var(--b-border-2); box-shadow: 0 4px 14px rgba(0,0,0,.07); transform: translateY(-1px); }
  .card:focus-visible { outline: 2px solid var(--b-accent); outline-offset: 2px; }
  .thumb {
    position: relative;
    width: 100%;
    aspect-ratio: 1 / 1;
    background: var(--b-bg-2);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .thumb .ph {
    display: none;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    font-size: 26px;
    font-weight: 700;
    color: var(--b-fg-3);
    background: var(--b-bg-2);
  }
  .thumb.noimg .ph { display: flex; }
  .thumb.noimg img { display: none; }
  .card-body { padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 4px; }
  .card-title {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .price { font-weight: 700; font-size: 14px; }
  .price small { font-weight: 500; color: var(--b-fg-3); font-size: 11px; margin-left: 4px; }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--b-bg-2);
    color: var(--b-fg-2);
    text-transform: capitalize;
    white-space: nowrap;
  }
  .badge.ok { background: #e7f6ee; color: #0b6a41; }
  .badge.warn { background: #fdf3d8; color: #7a5200; }
  .badge.bad { background: #fde8e6; color: #a11414; }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid var(--b-border-2);
    background: var(--b-bg);
    color: var(--b-fg);
    border-radius: var(--b-radius-sm);
    padding: 8px 12px;
    font: inherit;
    font-weight: 600;
    font-size: 13px;
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
  }
  .btn:hover { background: var(--b-bg-2); }
  .btn:disabled { opacity: .55; cursor: default; }
  .btn.primary { background: var(--b-accent); border-color: var(--b-accent); color: var(--b-accent-fg); }
  .btn.primary:hover { background: var(--b-accent-2); }
  .btn.ghost { border-color: transparent; background: transparent; padding-left: 6px; padding-right: 6px; }
  .btn.small { padding: 5px 9px; font-size: 12px; }
  .btn.block { width: 100%; }
  .panel {
    border: 1px solid var(--b-border);
    border-radius: var(--b-radius);
    padding: 12px;
    background: var(--b-bg);
  }
  .panel.tint { background: var(--b-bg-2); border-color: transparent; }
  .hero {
    position: relative;
    width: 100%;
    max-height: 260px;
    aspect-ratio: 4 / 3;
    background: var(--b-bg-2);
    border-radius: var(--b-radius);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .hero img { position: relative; z-index: 1; width: 100%; height: 100%; object-fit: contain; }
  .hero .ph { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 42px; font-weight: 700; color: var(--b-fg-3); }
  h2 { font-size: 16px; margin: 0; line-height: 1.3; }
  h3 { font-size: 13px; margin: 0; color: var(--b-fg-2); font-weight: 600; text-transform: uppercase; letter-spacing: .03em; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    border: 1px solid var(--b-border-2);
    background: var(--b-bg);
    color: var(--b-fg);
    border-radius: 999px;
    padding: 6px 11px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .chip:hover { background: var(--b-bg-2); }
  .chip.on { border-color: var(--b-accent); background: #e7f6ee; color: #0b6a41; }
  .chip:disabled { opacity: .45; cursor: default; text-decoration: line-through; }
  .stepper { display: inline-flex; align-items: center; border: 1px solid var(--b-border-2); border-radius: var(--b-radius-sm); overflow: hidden; }
  .stepper button { border: 0; background: var(--b-bg); color: var(--b-fg); width: 32px; height: 32px; font-size: 16px; cursor: pointer; }
  .stepper button:hover { background: var(--b-bg-2); }
  .stepper span { min-width: 28px; text-align: center; font-weight: 700; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 12px; color: var(--b-fg-2); font-weight: 600; }
  .field input {
    border: 1px solid var(--b-border-2);
    border-radius: var(--b-radius-sm);
    background: var(--b-bg);
    color: var(--b-fg);
    padding: 8px 10px;
    font: inherit;
    font-size: 13px;
    width: 100%;
  }
  .field input:focus { outline: 2px solid var(--b-accent); outline-offset: -1px; border-color: var(--b-accent); }
  .fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .fields .wide { grid-column: 1 / -1; }
  .fee { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; }
  .fee.total { font-weight: 700; font-size: 15px; padding-top: 8px; border-top: 1px solid var(--b-border); margin-top: 4px; }
  .error {
    background: #fde8e6;
    color: #8a1c12;
    border-radius: var(--b-radius-sm);
    padding: 8px 10px;
    font-size: 13px;
  }
  .note {
    background: var(--b-bg-2);
    color: var(--b-fg-2);
    border-radius: var(--b-radius-sm);
    padding: 8px 10px;
    font-size: 12px;
  }
  .pin {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: .08em;
    text-align: center;
    padding: 10px;
    border-radius: var(--b-radius-sm);
    background: var(--b-bg-2);
  }
  .loading { padding: 18px; text-align: center; color: var(--b-fg-2); }
  details summary { cursor: pointer; color: var(--b-fg-2); font-size: 12px; }
  pre { white-space: pre-wrap; word-break: break-word; font-size: 11px; background: var(--b-bg-2); padding: 8px; border-radius: var(--b-radius-sm); overflow: auto; max-height: 220px; }
  @media (max-width: 360px) { .fields { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div id="app"><div class="loading">Opening Bailey…</div></div>
<script>
(function () {
  'use strict';

  var root = document.getElementById('app');
  var nextId = 1;
  var pending = {};
  var hostContext = {};
  var hostCapabilities = {};
  var state = {
    view: 'loading',
    toolName: '',
    input: {},
    result: null,
    selected: null,
    detail: null,
    variantId: null,
    quantity: 1,
    quote: null,
    order: null,
    delivery: null,
    deliveryInput: null,
    deliveryDraft: null,
    deliveryOpen: false,
    busy: false,
    error: null,
    stockAmount: '2',
    stockChain: 'base',
    showJson: false
  };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function post(message) {
    try { window.parent.postMessage(message, '*'); } catch (error) {}
  }

  function request(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
      setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject(new Error('The host did not answer.'));
        }
      }, 120000);
    });
  }

  function notify(method, params) {
    post({ jsonrpc: '2.0', method: method, params: params || {} });
  }

  function parseText(content) {
    if (!Array.isArray(content)) return null;
    for (var i = 0; i < content.length; i += 1) {
      var part = content[i];
      if (part && part.type === 'text' && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch (error) { return { text: part.text }; }
      }
    }
    return null;
  }

  function callTool(name, args) {
    return request('tools/call', { name: name, arguments: args || {} }).then(function (result) {
      if (!result) throw new Error('The tool returned nothing.');
      var payload = result.structuredContent !== undefined ? result.structuredContent : parseText(result.content);
      if (result.isError) {
        var message = (payload && (payload.message || payload.error)) || 'The tool refused the request.';
        throw new Error(message);
      }
      return payload;
    });
  }

  function openLink(url) {
    if (!url) return;
    request('ui/open-link', { url: url }).catch(function () {
      try { window.open(url, '_blank', 'noopener'); } catch (error) {}
    });
  }

  function tellModel(text) {
    if (!text) return;
    request('ui/update-model-context', { content: [{ type: 'text', text: text }] }).catch(function () {});
  }

  function applyTheme() {
    var styles = hostContext.styles || {};
    var vars = styles.variables || {};
    Object.keys(vars).forEach(function (key) {
      if (typeof vars[key] === 'string') document.documentElement.style.setProperty(key, vars[key]);
    });
    if (hostContext.theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    if (hostContext.theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
  }

  function money(value) {
    if (!value) return '';
    var amount = value.amount != null ? String(value.amount) : '';
    var currency = value.currency ? String(value.currency) : '';
    return amount + (currency ? ' ' + currency : '');
  }

  function instructionAmount(amount) {
    if (!amount) return '';
    if (amount.amount != null) return money(amount);
    if (amount.units != null) return (Number(amount.units) / 100).toFixed(2) + (amount.currency ? ' ' + amount.currency : '');
    return '';
  }

  function routableItemId(id) {
    return typeof id === 'string' && /^(chowdeck|konga|jumia|supermart|cinema|opencommerce|crossmint):/i.test(id);
  }

  function merchantName(id) {
    var names = {
      chowdeck: 'Chowdeck', konga: 'Konga', jumia: 'Jumia', supermart: 'Supermart',
      cinema: 'Cinema', opencommerce: 'OpenCommerce', crossmint: 'Crossmint', booking: 'Booking', flights: 'Flights'
    };
    return names[id] || (id ? String(id).charAt(0).toUpperCase() + String(id).slice(1) : 'Store');
  }

  function viewFor(payload) {
    if (!payload || typeof payload !== 'object') return 'raw';
    if (Array.isArray(payload.items) && payload.items.length > 0) return 'cards';
    if (payload.quote_id) return 'quote';
    if (payload.buy && typeof payload.buy === 'object' && payload.buy.symbol) return 'stockfill';
    if (payload.order_id) return 'order';
    if (Array.isArray(payload.stocks) || (payload.solana && Array.isArray(payload.solana.stocks))) return 'stocks';
    if (payload.variants || payload.add_ons) return 'detail';
    if (payload.url || payload.page_url || payload.approval_url || payload.add_card_url || payload.verification_url || payload.cart_url || payload.signin_url || payload.connect_url) return 'link';
    return 'raw';
  }

  function onToolInput(params) {
    state.input = (params && params.arguments) || {};
    state.deliveryInput = state.input.delivery || null;
    if (!state.delivery && state.input.delivery && state.input.delivery.address) {
      state.delivery = state.input.delivery.address;
    }
  }

  function onToolResult(params) {
    var payload = params && params.structuredContent !== undefined ? params.structuredContent : parseText(params && params.content);
    state.result = payload;
    state.error = null;
    state.busy = false;
    state.selected = null;
    state.detail = null;
    state.variantId = null;
    state.quantity = 1;
    state.quote = null;
    state.order = null;
    state.deliveryDraft = null;
    state.showJson = false;
    if (payload && payload.order_id) state.order = payload;
    state.view = viewFor(payload);
    if (state.view === 'detail') {
      state.selected = payload;
      state.detail = payload;
    }
    render();
  }

  function render() {
    captureDeliveryDraft();
    if (state.view === 'loading') {
      root.innerHTML = '<div class="loading">Opening Bailey…</div>';
      return;
    }
    if (state.view === 'cards') { root.innerHTML = renderCards(); return; }
    if (state.view === 'detail') { root.innerHTML = renderDetail(); return; }
    if (state.view === 'quote') { root.innerHTML = renderQuote(); return; }
    if (state.view === 'order') { root.innerHTML = renderOrder(); return; }
    if (state.view === 'stockfill') { root.innerHTML = renderStockFill(); return; }
    if (state.view === 'stocks') { root.innerHTML = renderStocks(); return; }
    if (state.view === 'link') { root.innerHTML = renderLink(); return; }
    if (state.view === 'empty') { root.innerHTML = renderEmpty(); return; }
    root.innerHTML = renderRaw();
  }

  function errorBox() {
    return state.error ? '<div class="error">' + esc(state.error) + '</div>' : '';
  }

  function thumbHtml(item) {
    var initial = esc((item.title || '?').trim().charAt(0).toUpperCase());
    var img = item.image ? '<img src="' + esc(item.image) + '" alt="" loading="lazy" onerror="this.parentNode.classList.add(&quot;noimg&quot;)">' : '';
    return '<div class="thumb' + (item.image ? '' : ' noimg') + '">' + img + '<div class="ph">' + initial + '</div></div>';
  }

  function renderCards() {
    var items = (state.result && state.result.items) || [];
    var html = '<div class="stack">';
    if (state.result && state.result.note) html += '<div class="note">' + esc(state.result.note) + '</div>';
    html += '<div class="grid">';
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      html += '<button class="card" data-action="open-item" data-value="' + i + '">' +
        thumbHtml(item) +
        '<div class="card-body">' +
          '<div class="card-title">' + esc(item.title) + '</div>' +
          '<div class="row between"><span class="price">' + esc(money(item.price)) + '</span>' +
          '<span class="badge">' + esc(merchantName(item.merchant)) + '</span></div>' +
        '</div>' +
      '</button>';
    }
    html += '</div>';
    if (state.result && state.result.next_step) {
      html += '<div class="tiny">' + esc(state.result.next_step) + '</div>';
    }
    html += '</div>';
    return html;
  }

  function renderDetail() {
    var item = state.selected || {};
    var detail = state.detail || item;
    var variants = (detail && detail.variants) || [];
    var addOns = (detail && detail.add_ons) || [];
    var html = '<div class="stack">';
    html += '<div class="row between"><button class="btn ghost small" data-action="back">← Back</button>' +
      (item.url ? '<button class="btn small" data-action="open-link" data-value="' + esc(item.url) + '">Open on store ↗</button>' : '') +
      '</div>';
    html += '<div class="hero"><div class="ph">' + esc((item.title || '?').charAt(0).toUpperCase()) + '</div>' +
      (item.image ? '<img src="' + esc(item.image) + '" alt="" onerror="this.style.display=&quot;none&quot;">' : '') + '</div>';
    html += '<div class="stack" style="gap:4px"><h2>' + esc(item.title) + '</h2>' +
      '<div class="row"><span class="price" style="font-size:18px">' + esc(money(item.price)) + '</span>' +
      '<span class="badge">' + esc(merchantName(item.merchant)) + '</span></div></div>';
    html += errorBox();
    if (variants.length > 0) {
      var anyRoutable = false;
      for (var r = 0; r < variants.length; r += 1) {
        if (routableItemId(variants[r].id)) anyRoutable = true;
      }
      html += '<div class="stack" style="gap:6px"><h3>Choose a style</h3><div class="chips">';
      for (var v = 0; v < variants.length; v += 1) {
        var variant = variants[v];
        var selectable = routableItemId(variant.id);
        var on = state.variantId === variant.id;
        if (selectable) {
          html += '<button class="chip' + (on ? ' on' : '') + '" data-action="variant" data-value="' + esc(variant.id) + '"' + (variant.available === false ? ' disabled' : '') + '>' +
            esc(variant.title) + (variant.price ? ' · ' + esc(money(variant.price)) : '') + '</button>';
        } else {
          html += '<span class="chip">' + esc(variant.title) + (variant.price ? ' · ' + esc(money(variant.price)) : '') + '</span>';
        }
      }
      html += '</div>';
      if (!anyRoutable) html += '<div class="tiny">The store checkout asks for the style.</div>';
      html += '</div>';
    }
    if (addOns.length > 0) {
      html += '<div class="stack" style="gap:6px"><h3>Add-ons</h3><div class="chips">';
      for (var a = 0; a < addOns.length; a += 1) {
        html += '<span class="chip">' + esc(addOns[a].title) + ' · ' + esc(money(addOns[a].price)) + '</span>';
      }
      html += '</div></div>';
    }
    html += '<div class="row between"><span class="muted">Quantity</span>' +
      '<div class="stepper"><button data-action="qty-dec" aria-label="Less">−</button><span>' + state.quantity + '</span><button data-action="qty-inc" aria-label="More">+</button></div></div>';
    if (state.delivery && !state.deliveryOpen) {
      html += '<div class="panel tint"><div class="row between"><div class="grow"><div class="tiny">Deliver to</div>' +
        '<div>' + esc(state.delivery.name || '') + ' · ' + esc(state.delivery.street || '') + ', ' + esc(state.delivery.city || '') + ', ' + esc(state.delivery.state || '') + '</div></div>' +
        '<button class="btn ghost small" data-action="edit-delivery">Change</button></div></div>';
    } else {
      var d = state.deliveryDraft || state.delivery || {};
      html += '<div class="panel stack" style="gap:8px"><h3>Delivery details</h3>' +
        '<div class="fields">' +
          '<div class="field wide"><label>Full name</label><input id="d-name" value="' + esc(d.name || '') + '" placeholder="Ada Okonkwo" autocomplete="name"></div>' +
          '<div class="field"><label>Phone</label><input id="d-phone" value="' + esc(d.phone || '+234') + '" placeholder="+2348012345678" inputmode="tel"></div>' +
          '<div class="field"><label>City</label><input id="d-city" value="' + esc(d.city || '') + '" placeholder="Lagos"></div>' +
          '<div class="field wide"><label>Street</label><input id="d-street" value="' + esc(d.street || '') + '" placeholder="12 Admiralty Way, Lekki"></div>' +
          '<div class="field"><label>State</label><input id="d-state" value="' + esc(d.state || '') + '" placeholder="Lagos"></div>' +
          '<div class="field"><label>Email (optional)</label><input id="d-email" value="' + esc(d.email || '') + '" placeholder="ada@example.com" inputmode="email"></div>' +
          '<div class="field"><label>Postal code (optional)</label><input id="d-postal" value="' + esc(d.postal_code || '') + '" placeholder="106104"></div>' +
          '<div class="field"><label>Country (optional)</label><input id="d-country" value="' + esc(d.country || '') + '" placeholder="NG"></div>' +
        '</div>' +
        '<button class="btn small" data-action="save-delivery">Save delivery</button>' +
      '</div>';
    }
    html += '<button class="btn primary block" data-action="add-to-cart"' + (state.busy ? ' disabled' : '') + '>' +
      (state.busy ? 'Adding…' : 'Add to cart') + '</button>';
    html += '</div>';
    return html;
  }

  function renderQuote() {
    var quote = state.quote || state.result || {};
    var html = '<div class="stack">';
    html += '<div class="row between"><button class="btn ghost small" data-action="back">← Back</button>' +
      '<span class="badge">' + esc(merchantName(quote.merchant)) + '</span></div>';
    html += '<h2>' + esc(quote.title || 'Your cart') + '</h2>';
    html += errorBox();
    html += '<div class="panel stack" style="gap:6px">';
    if (quote.quantity) html += '<div class="fee"><span>' + esc(quote.quantity) + ' × ' + esc(money(quote.unit_price)) + '</span><span>' + esc(money(quote.subtotal)) + '</span></div>';
    if (quote.fees) {
      if (quote.fees.delivery && quote.fees.delivery.amount !== '0.00') html += '<div class="fee"><span>Delivery</span><span>' + esc(money(quote.fees.delivery)) + '</span></div>';
      if (quote.fees.service && quote.fees.service.amount !== '0.00') html += '<div class="fee"><span>Service</span><span>' + esc(money(quote.fees.service)) + '</span></div>';
      var other = quote.fees.other || [];
      for (var i = 0; i < other.length; i += 1) html += '<div class="fee"><span>Fee</span><span>' + esc(money(other[i])) + '</span></div>';
    }
    html += '<div class="fee total"><span>Total</span><span>' + esc(money(quote.total)) + '</span></div>';
    if (quote.total_local) html += '<div class="tiny">About ' + esc(money(quote.total_local)) + ' at the market rate</div>';
    if (quote.delivery) html += '<div class="tiny">' + esc(quote.delivery) + '</div>';
    html += '</div>';
    if (quote.paying) html += '<div class="note">' + esc(quote.paying) + '</div>';
    if (Array.isArray(quote.payment_modes) && quote.payment_modes.length > 0) {
      html += '<div class="stack" style="gap:6px"><h3>How to pay</h3>';
      for (var m = 0; m < quote.payment_modes.length; m += 1) {
        var mode = quote.payment_modes[m];
        html += '<div class="panel tint"><div class="row between"><strong>' + esc(mode.name) + '</strong><span class="badge">' + (mode.who_pays === 'Bailey' ? 'Bailey pays' : 'You pay') + '</span></div>' +
          '<div class="tiny" style="margin-top:4px">' + esc(mode.one_liner) + '</div></div>';
      }
      html += '</div>';
    }
    html += '<button class="btn primary block" data-action="pay"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Starting payment…' : 'Pay ' + esc(money(quote.total))) + '</button>';
    html += '<div class="tiny">Nothing is paid until you approve it with your passkey on the link that comes next.</div>';
    html += '</div>';
    return html;
  }

  function statusBadge(status) {
    var s = String(status || '').toLowerCase();
    var cls = 'badge';
    if (s === 'paid' || s === 'placed' || s === 'confirmed' || s === 'succeeded') cls += ' ok';
    else if (s === 'failed' || s === 'cancelled' || s === 'refused') cls += ' bad';
    else if (s.indexOf('await') >= 0 || s.indexOf('pending') >= 0 || s.indexOf('needs') >= 0 || s.indexOf('paying') >= 0) cls += ' warn';
    return '<span class="' + cls + '">' + esc(status || 'order') + '</span>';
  }

  function renderOrder() {
    var order = state.order || state.result || {};
    var html = '<div class="stack">';
    html += '<div class="row between"><span class="muted tiny">' + esc(order.order_id || '') + '</span>' + statusBadge(order.status) + '</div>';
    html += '<h2>' + esc(order.title || 'Your order') + '</h2>';
    html += errorBox();
    if (order.total) html += '<div class="price" style="font-size:18px">' + esc(money(order.total)) + '</div>';
    var finished = /^(paid|placed|shipped|confirmed|succeeded|failed|cancelled|refused)$/i.test(String(order.status || ''));
    if (!finished && order.instruction && typeof order.instruction === 'object') {
      var ins = order.instruction;
      html += '<div class="panel stack" style="gap:6px"><h3>Pay by bank transfer</h3>';
      if (ins.bank) html += '<div class="fee"><span>Bank</span><span>' + esc(ins.bank) + '</span></div>';
      if (ins.accountName) html += '<div class="fee"><span>Account name</span><span>' + esc(ins.accountName) + '</span></div>';
      if (ins.accountNumber) html += '<div class="fee"><span>Account number</span><span>' + esc(ins.accountNumber) + '</span></div>';
      if (ins.amount) html += '<div class="fee total"><span>Amount</span><span>' + esc(instructionAmount(ins.amount)) + '</span></div>';
      if (ins.reference) html += '<div class="fee"><span>Reference</span><span>' + esc(ins.reference) + '</span></div>';
      html += '</div>';
    }
    if (order.order_pin) html += '<div class="stack" style="gap:4px"><h3>Order PIN</h3><div class="pin">' + esc(order.order_pin) + '</div><div class="tiny">Give this to the rider at the door.</div></div>';
    var links = [];
    if (!finished) {
      if (order.approval_url) links.push({ label: 'Approve payment', url: order.approval_url, primary: true });
      if (order.add_card_url) links.push({ label: 'Add a card', url: order.add_card_url, primary: true });
      if (order.verification_url) links.push({ label: 'Verify identity', url: order.verification_url, primary: true });
      if (order.cart_url) links.push({ label: 'Open cart', url: order.cart_url, primary: true });
      if (order.payment_url) links.push({ label: 'Open payment page', url: order.payment_url, primary: true });
    }
    for (var i = 0; i < links.length; i += 1) {
      html += '<button class="btn ' + (links[i].primary ? 'primary ' : '') + 'block" data-action="open-link" data-value="' + esc(links[i].url) + '">' + esc(links[i].label) + ' ↗</button>';
    }
    if (order.next_step) html += '<div class="note">' + esc(order.next_step) + '</div>';
    if (order.order_id) html += '<button class="btn block" data-action="check-status"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Checking…' : 'Check status') + '</button>';
    html += '</div>';
    return html;
  }

  function renderStockFill() {
    var payload = state.result || {};
    var buy = payload.buy || {};
    var html = '<div class="stack">';
    html += '<div class="row between"><h2>' + esc(buy.symbol || 'Stock') + '</h2><span class="badge ok">' + (buy.mock ? 'Demo fill' : 'Filled') + '</span></div>';
    html += '<div class="panel stack" style="gap:6px">';
    if (buy.spent) html += '<div class="fee"><span>Spent</span><span>' + esc(buy.spent) + ' USDC</span></div>';
    if (buy.received) html += '<div class="fee"><span>Received</span><span>' + esc(buy.received) + ' ' + esc(buy.symbol || '') + '</span></div>';
    if (buy.txHash || buy.signature) html += '<div class="tiny" style="word-break:break-all">' + esc(buy.txHash || buy.signature) + '</div>';
    html += '</div>';
    if (buy.explorerUrl) html += '<button class="btn block" data-action="open-link" data-value="' + esc(buy.explorerUrl) + '">View on explorer ↗</button>';
    if (payload.next_step) html += '<div class="note">' + esc(payload.next_step) + '</div>';
    html += '</div>';
    return html;
  }

  function renderStocks() {
    var payload = state.result || {};
    var base = Array.isArray(payload.stocks) ? payload.stocks : [];
    var solana = (payload.solana && Array.isArray(payload.solana.stocks)) ? payload.solana.stocks : [];
    var html = '<div class="stack">';
    if (payload.limits) html += '<div class="note">Per buy: ' + esc(money(payload.limits.per_buy)) + ' · Weekly: ' + esc(money(payload.limits.weekly)) + '</div>';
    html += errorBox();
    if (base.length > 0) {
      html += '<h3>Base</h3><div class="grid">';
      for (var i = 0; i < base.length; i += 1) {
        var stock = base[i];
        html += '<div class="card" style="cursor:default"><div class="card-body">' +
          '<div class="card-title">' + esc(stock.symbol) + '</div>' +
          '<div class="tiny">' + esc(stock.name || '') + '</div>' +
          '<button class="btn small primary" data-action="stock-buy" data-value="' + esc(stock.symbol) + '" data-chain="base">Buy</button>' +
        '</div></div>';
      }
      html += '</div>';
    }
    if (solana.length > 0) {
      html += '<h3>Solana</h3><div class="grid">';
      for (var j = 0; j < solana.length; j += 1) {
        var token = solana[j];
        html += '<div class="card" style="cursor:default"><div class="card-body">' +
          '<div class="card-title">' + esc(token.symbol) + '</div>' +
          '<div class="tiny">' + esc(token.name || '') + '</div>' +
          (token.price_usd != null ? '<div class="price">$' + esc(Number(token.price_usd).toFixed(2)) + '</div>' : '') +
          '<button class="btn small primary" data-action="stock-buy" data-value="' + esc(token.symbol) + '" data-chain="solana">Buy</button>' +
        '</div></div>';
      }
      html += '</div>';
    }
    html += '<div class="panel stack" style="gap:6px"><h3>Buy amount (USDC)</h3>' +
      '<div class="row"><input id="stock-amount" class="grow" style="border:1px solid var(--b-border-2);border-radius:8px;padding:8px 10px;font:inherit;background:var(--b-bg);color:var(--b-fg)" value="' + esc(state.stockAmount) + '" inputmode="decimal">' +
      '<span class="tiny">USDC per buy</span></div></div>';
    html += '</div>';
    return html;
  }

  function renderLink() {
    var payload = state.result || {};
    var url = payload.url || payload.page_url || payload.approval_url || payload.add_card_url || payload.verification_url || payload.cart_url || payload.signin_url || payload.connect_url || '';
    var html = '<div class="stack">';
    html += '<h2>' + esc(payload.title || payload.merchant || 'Bailey') + '</h2>';
    if (payload.instruction) html += '<div class="note">' + esc(payload.instruction) + '</div>';
    if (payload.next_step) html += '<div class="note">' + esc(payload.next_step) + '</div>';
    if (payload.linked !== undefined) html += '<div class="row"><span class="badge ' + (payload.linked ? 'ok' : 'warn') + '">' + (payload.linked ? 'Card saved' : 'No card saved yet') + '</span></div>';
    if (Array.isArray(payload.cards) && payload.cards.length > 0) {
      html += '<div class="stack" style="gap:4px"><h3>Saved cards</h3>';
      for (var i = 0; i < payload.cards.length; i += 1) html += '<div class="panel tint tiny">' + esc(payload.cards[i].payment_method_id || payload.cards[i].id || 'card') + '</div>';
      html += '</div>';
    }
    if (url) html += '<button class="btn primary block" data-action="open-link" data-value="' + esc(url) + '">Open ↗</button>';
    html += '</div>';
    return html;
  }

  function renderEmpty() {
    return '<div class="stack"><div class="note">' + esc(state.error || 'Nothing to show yet. Ask Bailey to search for something.') + '</div></div>';
  }

  function renderRaw() {
    var payload = state.result;
    var html = '<div class="stack">';
    if (payload && typeof payload === 'object') {
      if (payload.message) html += '<div class="note">' + esc(payload.message) + '</div>';
      if (payload.say_this) html += '<div class="note">' + esc(payload.say_this) + '</div>';
      if (payload.paying) html += '<div class="note">' + esc(payload.paying) + '</div>';
      if (payload.next_step) html += '<div class="note">' + esc(payload.next_step) + '</div>';
      if (payload.note) html += '<div class="note">' + esc(payload.note) + '</div>';
      if (payload.url) html += '<button class="btn primary block" data-action="open-link" data-value="' + esc(payload.url) + '">Open ↗</button>';
    } else if (typeof payload === 'string') {
      html += '<div class="note">' + esc(payload) + '</div>';
    }
    html += '<details><summary>Details</summary><pre>' + esc(JSON.stringify(payload, null, 2)) + '</pre></details>';
    html += '</div>';
    return html;
  }

  function readDelivery() {
    function value(id) {
      var el = document.getElementById(id);
      return el ? String(el.value || '').trim() : '';
    }
    var address = {
      name: value('d-name'),
      phone: value('d-phone'),
      street: value('d-street'),
      city: value('d-city'),
      state: value('d-state')
    };
    var email = value('d-email');
    var postal = value('d-postal');
    var country = value('d-country');
    if (email) address.email = email;
    if (postal) address.postal_code = postal;
    if (country) address.country = country.toUpperCase();
    return address;
  }

  function validateDelivery(address) {
    if (!address.name) return 'Enter the name for delivery.';
    if (!/^\\+234\\d{10}$/.test(address.phone)) return 'Enter the phone number as +234 followed by 10 digits.';
    if (!address.street) return 'Enter the street address.';
    if (!address.city) return 'Enter the city.';
    if (!address.state) return 'Enter the state.';
    return null;
  }

  function captureDeliveryDraft() {
    if (!state.deliveryOpen) return;
    if (!document.getElementById('d-name')) return;
    state.deliveryDraft = readDelivery();
  }

  function openItem(item) {
    state.selected = item;
    state.detail = null;
    state.variantId = null;
    state.quantity = 1;
    state.error = null;
    state.view = 'detail';
    render();
    if (item.merchant === 'crossmint' || item.merchant === 'cinema' || String(item.id || '').indexOf('cinema:') === 0) return;
    callTool('item', { item_id: item.id }).then(function (detail) {
      if (state.selected !== item) return;
      state.detail = detail;
      render();
    }).catch(function () {});
  }

  function userRefArg() {
    return state.input && state.input.user_ref ? { user_ref: state.input.user_ref } : {};
  }

  function addToCart() {
    var item = state.selected;
    if (!item) return;
    if (!state.delivery || state.deliveryOpen) {
      var address = readDelivery();
      var problem = validateDelivery(address);
      if (problem) { state.error = problem; state.deliveryOpen = true; render(); return; }
      state.delivery = address;
      state.deliveryDraft = null;
      state.deliveryOpen = false;
    }
    state.busy = true;
    state.error = null;
    render();
    var itemId = routableItemId(state.variantId) ? state.variantId : item.id;
    callTool('quote', Object.assign({
      item_id: itemId,
      quantity: state.quantity,
      delivery: { address: state.delivery }
    }, userRefArg())).then(function (quote) {
      state.busy = false;
      state.quote = quote;
      state.view = 'quote';
      render();
      tellModel('The person picked "' + (item.title || 'an item') + '"' + (itemId !== item.id ? ' (variant ' + itemId + ')' : '') + ' × ' + state.quantity + ' and added it to the cart. Quote ' + (quote.quote_id || '') + ' totals ' + money(quote.total) + '.');
    }).catch(function (error) {
      state.busy = false;
      state.error = error.message || 'Could not price that item.';
      render();
    });
  }

  function pay() {
    var quote = state.quote || state.result;
    if (!quote || !quote.quote_id) return;
    state.busy = true;
    state.error = null;
    render();
    var key = 'ui_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    var delivery = state.delivery ? { address: state.delivery } : (state.deliveryInput || { address: {} });
    callTool('buy', Object.assign({
      quote_id: quote.quote_id,
      delivery: delivery,
      max_spend: { amount: quote.total.amount, currency: quote.total.currency },
      idempotency_key: key
    }, userRefArg())).then(function (order) {
      state.busy = false;
      state.order = order;
      state.view = 'order';
      render();
      tellModel('The person started paying ' + money(quote.total) + ' for "' + (quote.title || 'the order') + '". Order ' + (order.order_id || '') + ' is ' + (order.status || 'started') + '.');
    }).catch(function (error) {
      state.busy = false;
      state.error = error.message || 'Could not start the payment.';
      render();
    });
  }

  function checkStatus() {
    var order = state.order || state.result;
    if (!order || !order.order_id) return;
    state.busy = true;
    state.error = null;
    render();
    callTool('status', { order_id: order.order_id }).then(function (fresh) {
      state.busy = false;
      state.order = Object.assign({}, state.order || {}, fresh);
      render();
    }).catch(function (error) {
      state.busy = false;
      state.error = error.message || 'Could not read the order.';
      render();
    });
  }

  function buyStock(symbol, chain) {
    var input = document.getElementById('stock-amount');
    var amount = input ? String(input.value || '').trim() : state.stockAmount;
    state.stockAmount = amount || '2';
    if (!/^\\d+(?:\\.\\d{1,2})?$/.test(state.stockAmount)) {
      state.error = 'Enter the USDC amount with at most two decimals.';
      render();
      return;
    }
    state.busy = true;
    state.error = null;
    render();
    callTool('buy_stock', Object.assign({ symbol: symbol, amount: state.stockAmount, chain: chain || 'base' }, userRefArg())).then(function (bought) {
      state.busy = false;
      state.result = bought;
      state.view = viewFor(bought);
      render();
    }).catch(function (error) {
      state.busy = false;
      state.error = error.message || 'Could not buy that stock.';
      render();
    });
  }

  root.addEventListener('click', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target) return;
    var action = target.getAttribute('data-action');
    var value = target.getAttribute('data-value');
    if (action === 'open-item') {
      var items = (state.result && state.result.items) || [];
      var index = Number(value);
      if (items[index]) openItem(items[index]);
    } else if (action === 'back') {
      state.view = state.quote ? 'cards' : 'cards';
      state.error = null;
      state.quote = null;
      state.order = null;
      render();
    } else if (action === 'open-link') {
      openLink(value);
    } else if (action === 'variant') {
      state.variantId = value;
      render();
    } else if (action === 'qty-dec') {
      state.quantity = Math.max(1, state.quantity - 1);
      render();
    } else if (action === 'qty-inc') {
      state.quantity = Math.min(10, state.quantity + 1);
      render();
    } else if (action === 'edit-delivery') {
      state.deliveryDraft = state.delivery || {};
      state.deliveryOpen = true;
      render();
    } else if (action === 'save-delivery') {
      var address = readDelivery();
      var problem = validateDelivery(address);
      if (problem) { state.error = problem; render(); return; }
      state.delivery = address;
      state.deliveryDraft = null;
      state.deliveryOpen = false;
      state.error = null;
      render();
    } else if (action === 'add-to-cart') {
      addToCart();
    } else if (action === 'pay') {
      pay();
    } else if (action === 'check-status') {
      checkStatus();
    } else if (action === 'stock-buy') {
      buyStock(value, target.getAttribute('data-chain'));
    }
  });

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.id !== undefined && (data.result !== undefined || data.error !== undefined)) {
      var waiter = pending[data.id];
      if (!waiter) return;
      delete pending[data.id];
      if (data.error) waiter.reject(new Error(data.error.message || 'The host refused the request.'));
      else waiter.resolve(data.result);
      return;
    }
    if (data.method === 'ui/notifications/tool-input') onToolInput(data.params);
    else if (data.method === 'ui/notifications/tool-result') onToolResult(data.params);
    else if (data.method === 'ui/notifications/tool-cancelled') {
      state.busy = false;
      state.error = (data.params && data.params.reason) || 'The tool was cancelled.';
      render();
    } else if (data.method === 'ui/notifications/host-context-changed') {
      Object.assign(hostContext, data.params || {});
      applyTheme();
    } else if (data.method === 'ui/resource-teardown') {
      post({ jsonrpc: '2.0', id: data.id, result: {} });
    }
  });

  function reportSize() {
    try {
      notify('ui/notifications/size-changed', {
        width: document.documentElement.clientWidth || 360,
        height: Math.max(document.body.scrollHeight, root.scrollHeight, 40)
      });
    } catch (error) {}
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(reportSize).observe(document.body);
  }
  window.addEventListener('resize', reportSize);

  request('ui/initialize', {
    appInfo: { name: 'Bailey', version: '1.0.0' },
    appCapabilities: { tools: {} },
    protocolVersion: '2025-06-18'
  }).then(function (result) {
    hostContext = (result && result.hostContext) || {};
    hostCapabilities = (result && result.hostCapabilities) || {};
    applyTheme();
    notify('ui/notifications/initialized', {});
    if (state.view === 'loading') { state.view = 'empty'; render(); }
    reportSize();
  }).catch(function () {
    if (state.view === 'loading') {
      state.view = 'empty';
      state.error = 'Bailey could not reach the host.';
      render();
    }
  });
})();
</script>
</body>
</html>`;
