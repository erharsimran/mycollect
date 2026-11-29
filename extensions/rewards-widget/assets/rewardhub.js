// Rewards widget — RewardHub storefront.
//
// Plain vanilla JS, no framework: the theme loads this as a plain
// <script>, so there is no build step and no dependency to go stale.
//
// The golden rule: the widget starts hidden (the Liquid sets
// display:none) and is revealed ONLY after a successful balance call
// for a logged-in customer. Any failure — logged out, network error,
// bad response — leaves it hidden. A broken widget must never show an
// error box on the storefront.
//
// Shopify adds the signed query params (shop, logged_in_customer_id,
// signature) to the proxied request server-side, so the fetch needs no
// credentials or params of its own. The customer is never identified
// from this script — the server reads the signed customer id.

(function () {
  var widget = document.getElementById("rh-widget");
  if (!widget) return;

  // Hide the widget: the only thing any failure path does. The mount
  // starts hidden, so this is a no-op unless a previous step revealed it.
  function hideWidget() {
    widget.style.display = "none";
  }

  function showWidget() {
    widget.style.display = "";
  }

  var heading = widget.getAttribute("data-rh-heading") || "My Rewards";
  var showCheckinSetting = widget.getAttribute("data-rh-show-checkin") === "true";
  var liquidCurrency = widget.getAttribute("data-rh-currency") || "USD";
  var cartSubtotalCents = parseInt(
    widget.getAttribute("data-rh-cart-subtotal-cents") || "0",
    10,
  );
  if (!Number.isFinite(cartSubtotalCents) || cartSubtotalCents < 0) {
    cartSubtotalCents = 0;
  }

  var pointsEl = widget.querySelector("[data-rh-points]");
  var valueEl = widget.querySelector("[data-rh-value]");
  var headingEl = widget.querySelector("[data-rh-heading-text]");
  var form = widget.querySelector("[data-rh-redeem-form]");
  var input = widget.querySelector("[data-rh-points-input]");
  var quickEl = widget.querySelector("[data-rh-quick]");
  var previewEl = widget.querySelector("[data-rh-preview]");
  var codeBox = widget.querySelector("[data-rh-code-box]");
  var codeEl = widget.querySelector("[data-rh-code]");
  var codeNoteEl = widget.querySelector("[data-rh-code-note]");
  var copyBtn = widget.querySelector("[data-rh-copy]");
  var errorEl = widget.querySelector("[data-rh-error]");
  var checkinBtn = widget.querySelector("[data-rh-checkin]");
  var checkinNoteEl = widget.querySelector("[data-rh-checkin-note]");

  var state = {
    balance: 0,
    pointsPerDollarValue: 100,
    visitPoints: 0,
    currency: liquidCurrency,
  };

  function formatMoney(cents) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: state.currency || liquidCurrency,
      }).format(cents / 100);
    } catch (e) {
      return (cents / 100).toFixed(2);
    }
  }

  function formatExpiry(iso) {
    try {
      return new Date(iso).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
    } catch (e) {
      return iso;
    }
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.textContent = "";
    errorEl.hidden = true;
  }

  // Even-dollar quick picks: $5, $4, $3… down from the customer's max,
  // at most 5 options. Whole dollars keep the mental math ("500 points
  // is $5") exact at any redemption rate.
  function renderQuickOptions() {
    quickEl.innerHTML = "";
    var maxDollars = Math.floor(
      state.balance / state.pointsPerDollarValue,
    );
    for (
      var dollars = maxDollars;
      dollars >= Math.max(1, maxDollars - 4);
      dollars--
    ) {
      (function (d) {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "rh-widget__quick-btn";
        button.textContent = "$" + d + " off";
        button.addEventListener("click", function () {
          input.value = String(d * state.pointsPerDollarValue);
          updatePreview();
        });
        quickEl.appendChild(button);
      })(dollars);
    }
  }

  function updatePreview() {
    var points = parseInt(input.value, 10);
    if (!Number.isFinite(points) || points <= 0) {
      previewEl.textContent = "";
      return;
    }
    if (points > state.balance) {
      previewEl.textContent =
        "You have " + state.balance + " points — not enough for " + points + ".";
      return;
    }
    var dollars = Math.floor(points / state.pointsPerDollarValue);
    if (dollars <= 0) {
      previewEl.textContent =
        "That's less than $1 off — add more points for a whole-dollar reward.";
      return;
    }
    previewEl.textContent =
      points + " points = " + formatMoney(dollars * 100) + " off your order.";
  }

  function renderBalance(balance) {
    state.balance = balance.balance;
    state.pointsPerDollarValue = balance.pointsPerDollarValue;
    state.visitPoints = balance.visitPoints;
    if (balance.currency) state.currency = balance.currency;

    headingEl.textContent = heading;
    pointsEl.textContent = state.balance + " points";
    valueEl.textContent =
      state.balance > 0
        ? " — worth " + formatMoney(balance.dollarValueCents)
        : "";
    renderQuickOptions();
    updatePreview();

    if (
      showCheckinSetting &&
      state.visitPoints > 0 &&
      checkinBtn
    ) {
      checkinBtn.hidden = false;
    }
  }

  function fetchBalance() {
    return fetch("/apps/rewardhub/balance", {
      headers: { Accept: "application/json" },
    }).then(function (response) {
      if (!response.ok) throw new Error("balance unavailable");
      return response.json();
    });
  }

  function refreshBalance() {
    return fetchBalance()
      .then(function (balance) {
        renderBalance(balance);
      })
      .catch(function () {
        hideWidget();
      });
  }

  input.addEventListener("input", updatePreview);

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    clearError();
    var points = parseInt(input.value, 10);
    if (!Number.isFinite(points) || points <= 0) {
      showError("Enter how many points to redeem.");
      return;
    }
    var body = { points: points };
    // Only send a subtotal when the cart actually has one: an empty
    // cart means there is nothing to discount, and the server treats a
    // missing subtotal as "no sale to check the cap against".
    if (cartSubtotalCents > 0) body.saleSubtotalCents = cartSubtotalCents;

    fetch("/apps/rewardhub/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (result) {
        if (!result.ok) {
          showError(
            result.data.message || "Could not create your code. Try again.",
          );
          return;
        }
        codeEl.textContent = result.data.code;
        codeNoteEl.textContent =
          "Worth " +
          formatMoney(result.data.amountCents) +
          " — use it at checkout before " +
          formatExpiry(result.data.expiresAt) +
          ". One use only.";
        codeBox.hidden = false;
        // The balance changed; refresh it so the widget stays truthful.
        return refreshBalance();
      })
      .catch(function () {
        showError("Could not create your code. Try again.");
      });
  });

  copyBtn.addEventListener("click", function () {
    var code = codeEl.textContent || "";
    function done() {
      copyBtn.textContent = "Copied!";
      setTimeout(function () {
        copyBtn.textContent = "Copy code";
      }, 2000);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done, function () {
        fallbackCopy(code, done);
      });
    } else {
      fallbackCopy(code, done);
    }
  });

  function fallbackCopy(text, done) {
    var textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      document.execCommand("copy");
    } catch (e) {
      /* clipboard unavailable — the code is still visible to copy by hand */
    }
    document.body.removeChild(textarea);
    done();
  }

  checkinBtn.addEventListener("click", function () {
    checkinBtn.disabled = true;
    fetch("/apps/rewardhub/checkin", {
      method: "POST",
      headers: { Accept: "application/json" },
    })
      .then(function (response) {
        return response.json().then(function (data) {
          return { ok: response.ok, data: data };
        });
      })
      .then(function (result) {
        if (!result.ok || !result.data.enabled) {
          checkinNoteEl.textContent = "Check-in is not available right now.";
          return;
        }
        if (result.data.alreadyCheckedIn) {
          checkinNoteEl.textContent =
            "Already checked in today — come back tomorrow.";
        } else if (result.data.awarded) {
          checkinNoteEl.textContent =
            "Checked in! +" + result.data.points + " points.";
        }
        return refreshBalance();
      })
      .catch(function () {
        checkinNoteEl.textContent = "Check-in failed. Try again.";
      })
      .finally(function () {
        checkinBtn.disabled = false;
      });
  });

  // Boot: balance first, reveal only on success. Any failure hides the
  // widget (it starts hidden, so there is nothing to undo).
  fetchBalance()
    .then(function (balance) {
      renderBalance(balance);
      showWidget();
    })
    .catch(function () {
      hideWidget();
    });
})();
