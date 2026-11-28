/* RewardHub storefront widget. No dependencies. All server text is inserted with textContent (never innerHTML). */
(function () {
  "use strict";

  var ERRORS = {
    not_logged_in: "Please log in to use your points.",
    insufficient_points: "You don't have enough points for that.",
    below_minimum: "That's below the minimum you can redeem.",
    invalid_points: "Choose a number of points to redeem.",
    cart_empty: "Add something to your cart first.",
    redemption_disabled: "Redeeming points is turned off right now.",
    no_rate_configured: "Redeeming points isn't set up yet.",
    unknown_reward: "That reward isn't available any more.",
    no_shipping_to_discount: "There's no shipping to discount.",
    discount_creation_failed: "We couldn't create your discount. Your points were not used. Please try again.",
    request_failed_earlier: "That request didn't go through. Please try again.",
    bad_request: "Something went wrong. Please try again."
  };

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") el.className = attrs[k];
      else if (k === "text") el.textContent = attrs[k];
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) el.setAttribute(k, attrs[k]);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return el;
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "r-" + Date.now() + "-" + Math.random().toString(16).slice(2);
  }

  function api(root, path, body) {
    var base = root.getAttribute("data-proxy");
    var opts = body === undefined
      ? { credentials: "same-origin" }
      : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    return fetch(base + path, opts).then(function (r) {
      return r.json().catch(function () { return { ok: false, reason: "bad_request" }; });
    });
  }

  function money(minor, cur) {
    var d = cur.decimals;
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: cur.code, minimumFractionDigits: d, maximumFractionDigits: d }).format(minor / Math.pow(10, d));
    } catch (e) {
      return (minor / Math.pow(10, d)).toFixed(d) + " " + cur.code;
    }
  }

  function num(n) { return new Intl.NumberFormat().format(n); }

  function label(data, n) { return n === 1 ? data.pointsLabel.singular : data.pointsLabel.plural; }

  function cartSubtotal() {
    return fetch("/cart.js", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (c) { return c.items_subtotal_price || 0; })
      .catch(function () { return 0; });
  }

  function applyCode(code) {
    window.location.href = "/discount/" + encodeURIComponent(code) + "?redirect=" + encodeURIComponent("/cart");
  }

  function render(root, data) {
    var heading = root.getAttribute("data-heading") || "Rewards";
    var msg = h("div");
    root.textContent = "";
    root.appendChild(h("h3", { text: heading }));

    if (!data.loggedIn) {
      root.appendChild(h("p", { class: "rh-muted", text: "Log in to see and use your points." }));
      root.appendChild(h("a", { class: "rh-btn rh-primary", href: root.getAttribute("data-login-url") || "/account/login", text: "Log in" }));
      return;
    }

    root.appendChild(h("div", { class: "rh-balance", text: num(data.balance) + " " + label(data, data.balance) }));

    function say(text, isError) {
      msg.textContent = "";
      if (text) msg.appendChild(h("div", { class: "rh-msg" + (isError ? " rh-error" : ""), text: text }));
    }
    root.appendChild(msg);

    function refreshBalance() {
      var el = root.querySelector(".rh-balance");
      if (el) el.textContent = num(data.balance) + " " + label(data, data.balance);
    }

    if (data.activeCode) {
      var c = data.activeCode;
      root.appendChild(h("p", { class: "rh-muted", text: "Your discount code is ready:" }));
      root.appendChild(h("div", { class: "rh-row" },
        h("span", { class: "rh-code", text: c.code }),
        h("button", { class: "rh-primary", onclick: function () { applyCode(c.code); }, text: "Apply to cart" })
      ));
      root.appendChild(h("p", { class: "rh-muted", text: "Expires " + new Date(c.expiresAt).toLocaleString() }));
    }

    // ---- daily check-in
    if (data.hasVisitRule && root.getAttribute("data-show-checkin") !== "false") {
      var checkBtn = h("button", { text: "Check in for points" });
      checkBtn.addEventListener("click", function () {
        checkBtn.disabled = true;
        api(root, "/checkin", {}).then(function (r) {
          if (r && r.ok) {
            if (r.awardedPoints > 0) {
              say("+" + num(r.awardedPoints) + " " + label(data, r.awardedPoints) + "!", false);
              data.balance += r.awardedPoints;
              refreshBalance();
            } else say("You've already checked in. Come back later!", false);
          } else say(ERRORS[(r || {}).reason] || ERRORS.bad_request, true);
          checkBtn.disabled = false;
        });
      });
      root.appendChild(h("div", { class: "rh-row" }, checkBtn));
    }

    var opts = data.options;
    if (!opts || !opts.enabled) return;

    root.appendChild(h("hr", { class: "rh-hr" }));

    function redeem(body, button) {
      if (button) button.disabled = true;
      say("Creating your discount...", false);
      cartSubtotal().then(function (subtotal) {
        body.requestId = uuid();
        body.cartSubtotalMinor = subtotal;
        return api(root, "/redeem", body);
      }).then(function (r) {
        if (r && r.ok) {
          say("Done! Applying code " + r.code + " to your cart...", false);
          applyCode(r.code);
        } else {
          say(ERRORS[(r || {}).reason] || ERRORS.bad_request, true);
          if (button) button.disabled = false;
        }
      }).catch(function () { say(ERRORS.bad_request, true); if (button) button.disabled = false; });
    }

    // ---- free-form redemption
    if (opts.rate) {
      var rate = opts.rate;
      var step = Math.max(1, opts.stepPoints || 1);
      var min = Math.max(step, opts.minPoints || 0);
      var choices = [];
      for (var p = Math.ceil(min / step) * step; p <= data.balance && choices.length < 8; p += step) choices.push(p);
      if (choices.length) {
        var select = h("select", { "aria-label": "Points to redeem" });
        choices.forEach(function (pts) {
          var off = Math.floor(pts * rate.valueMinor / rate.points);
          select.appendChild(h("option", { value: String(pts), text: num(pts) + " " + label(data, pts) + " = " + money(off, data.currency) + " off" }));
        });
        var go = h("button", { class: "rh-primary", text: "Redeem" });
        go.addEventListener("click", function () { redeem({ kind: "rate", points: Number(select.value) }, go); });
        root.appendChild(h("div", { class: "rh-row" }, select, go));
        if (opts.maxPercentOfOrderBp < 10000) {
          root.appendChild(h("p", { class: "rh-muted", text: "Points can cover up to " + (opts.maxPercentOfOrderBp / 100) + "% of an order." }));
        }
      } else if (!opts.catalog.length) {
        root.appendChild(h("p", { class: "rh-muted", text: "Earn " + num(min) + " " + label(data, min) + " to unlock your first discount." }));
      }
    }

    // ---- fixed rewards
    (opts.catalog || []).forEach(function (item) {
      var b = h("button", { text: "Get" });
      b.disabled = !item.affordable;
      b.addEventListener("click", function () { redeem({ kind: "catalog", rewardId: item.id }, b); });
      root.appendChild(h("div", { class: "rh-row" },
        h("span", { text: item.name + " (" + num(item.pointsCost) + " " + label(data, item.pointsCost) + ")" }), b));
    });
  }

  function init(root) {
    if (root.getAttribute("data-rh-ready")) return;
    root.setAttribute("data-rh-ready", "1");
    root.appendChild(h("p", { class: "rh-muted", text: "Loading..." }));
    api(root, "/balance").then(function (data) {
      if (!data || data.error) { root.style.display = "none"; return; } // app not reachable: stay invisible
      render(root, data);
    }).catch(function () { root.style.display = "none"; });
  }

  function boot() {
    document.querySelectorAll(".rh-widget").forEach(init);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
  // Theme editor re-renders sections without a page load.
  document.addEventListener("shopify:section:load", boot);
})();
