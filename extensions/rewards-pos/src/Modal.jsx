import { useCallback, useEffect, useState } from "react";
import {
  Banner,
  Button,
  Navigator,
  NumberField,
  QRCode,
  Screen,
  ScrollView,
  Stack,
  Text,
  reactExtension,
  useApi,
  useCartSubscription,
} from "@shopify/ui-extensions-react/point-of-sale";
import { APP_URL } from "./config";

/** Cart subtotal comes back as a formatted string ("$42.50") — turn it into minor units. */
function subtotalMinor(cart, decimals) {
  const n = parseFloat(String(cart?.subtotal ?? "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10 ** decimals);
}

function reasonText(reason) {
  return (
    {
      redemption_disabled: "Redemption is switched off in the program.",
      no_rate_configured: "No points-to-money rate is configured.",
      invalid_points: "Enter whole points to spend.",
      insufficient_points: "The customer does not have that many points.",
      below_minimum: "Below the minimum redemption for this program.",
      cart_empty: "The cart is empty.",
      unknown_reward: "That reward no longer exists.",
      discount_creation_failed: "Shopify refused the code — no points were spent, try again.",
      request_failed_earlier: "That code request already failed — no points were spent.",
    }[reason] ?? "Could not create a code."
  );
}

function ModalExtension() {
  const api = useApi("pos.home.modal.render");
  const cart = useCartSubscription();
  const customerId = cart?.customer?.id;
  const shopDomain = api.session.currentSession.shopDomain;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [info, setInfo] = useState(null); // balance response from GET /pos/redeem
  const [points, setPoints] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [code, setCode] = useState(null); // { code, amountMinor, expiresAt, ... } after a redeem
  const [applied, setApplied] = useState(false);
  const [applyNote, setApplyNote] = useState("");

  const loadBalance = useCallback(async () => {
    if (!customerId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const token = await api.session.getSessionToken();
      if (!token) {
        setError("This POS user has no permission for the RewardHub app — log in to POS with a staff account that can use the app.");
        return;
      }
      const res = await fetch(`${APP_URL}/pos/redeem?customerId=${customerId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError(data?.reason ? reasonText(data.reason) : "Could not load the customer's points.");
        return;
      }
      setInfo(data);
      if (data.activeCode) setCode(data.activeCode);
    } catch {
      setError("Could not reach the RewardHub app — check the connection and that the app is running.");
    } finally {
      setLoading(false);
    }
  }, [api.session, customerId]);

  useEffect(() => {
    loadBalance();
  }, [loadBalance]);

  const redeem = async (kind, value) => {
    if (!customerId || !info) return;
    setRedeeming(true);
    setError("");
    setApplyNote("");
    try {
      const token = await api.session.getSessionToken();
      if (!token) {
        setError("This POS user has no permission for the RewardHub app.");
        return;
      }
      const res = await fetch(`${APP_URL}/pos/redeem`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          customerId: String(customerId),
          kind,
          ...(kind === "rate" ? { points: value } : { rewardId: value }),
          cartSubtotalMinor: subtotalMinor(cart, info.currency.decimals),
          shippingMinor: 0,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError(data?.reason ? reasonText(data.reason) : "Could not create a code.");
        return;
      }
      setCode(data);
      setApplied(false);
      setPoints("");
      setInfo((prev) => (prev ? { ...prev, balance: data.balance } : prev));
    } catch {
      setError("Could not reach the RewardHub app — no points were spent, try again.");
    } finally {
      setRedeeming(false);
    }
  };

  const applyCode = async () => {
    if (!code?.code) return;
    try {
      // Cart API (2025-07): validates the code and applies it to this cart.
      await api.cart.addCartCodeDiscount(code.code);
      setApplied(true);
      api.toast.show("Discount applied to the cart");
    } catch {
      // The code is still valid — staff can apply it with the POS Apply discount tile.
      setApplyNote("Could not apply it automatically. Type the code into the POS Apply discount tile instead.");
    }
  };

  const rate = info?.options?.rate;
  const pointsNum = parseInt(points, 10);
  const canRedeemRate =
    Boolean(rate) && Number.isInteger(pointsNum) && pointsNum > 0 && pointsNum <= (info?.balance ?? 0);

  return (
    <Navigator>
      <Screen name="RewardHub" title="RewardHub" isLoading={loading}>
        <ScrollView>
          <Stack direction="block" spacing={2}>
            {!customerId && (
              <Banner title="No customer on this cart" variant="alert">
                Add the customer to the cart first — points belong to a customer.
              </Banner>
            )}
            {error && <Banner title="Something went wrong" variant="error">{error}</Banner>}

            {info && (
              <Text variant="headingLarge">
                {info.balance.toLocaleString()} {info.pointsLabel}
              </Text>
            )}
            {info && <Text>Cart subtotal: {cart?.subtotal ?? "—"}</Text>}

            {code && (
              <Stack direction="block" spacing={2}>
                <Banner title={applied ? "Discount applied" : "Code ready"} variant="confirmation">
                  Code {code.code}
                  {code.amountMinor != null && info
                    ? ` — ${(code.amountMinor / 10 ** info.currency.decimals).toFixed(info.currency.decimals)} ${info.currency.code} off`
                    : ""}
                  {code.expiresAt ? ` — expires ${new Date(code.expiresAt).toLocaleTimeString()}` : ""}
                </Banner>
                <QRCode value={`https://${shopDomain}/discount/${code.code}`} />
                <Text>Scan the code, or type it into the POS Apply discount tile.</Text>
                {!applied && (
                  <Button title="Apply code to cart" type="primary" onPress={applyCode} />
                )}
                {applyNote && <Text>{applyNote}</Text>}
              </Stack>
            )}

            {info?.options?.enabled && !code && (
              <Stack direction="block" spacing={2}>
                {rate && (
                  <Stack direction="block" spacing={2}>
                    <NumberField
                      label={`Points to spend (${rate.points} points = ${(rate.valueMinor / 100).toFixed(2)} ${info.currency.code})`}
                      value={points}
                      onChange={setPoints}
                      inputMode="numeric"
                      min={info.options.minPoints}
                      max={info.balance}
                    />
                    <Button
                      title="Redeem points for a discount code"
                      type="primary"
                      isDisabled={!canRedeemRate || redeeming}
                      isLoading={redeeming}
                      onPress={() => redeem("rate", pointsNum)}
                    />
                  </Stack>
                )}
                {info.options.catalog
                  .filter((item) => item.affordable)
                  .map((item) => (
                    <Button
                      key={item.id}
                      title={`${item.label} — ${item.pointsCost} points`}
                      isDisabled={redeeming}
                      onPress={() => redeem("catalog", item.id)}
                    />
                  ))}
                {info.options.catalog.length > 0 && info.options.catalog.every((item) => !item.affordable) && (
                  <Text>No catalog reward is affordable on this balance yet.</Text>
                )}
              </Stack>
            )}
          </Stack>
        </ScrollView>
      </Screen>
    </Navigator>
  );
}

export default reactExtension("pos.home.modal.render", () => <ModalExtension />);
