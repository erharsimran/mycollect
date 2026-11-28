import { reactExtension, Tile, useApi, useCartSubscription } from "@shopify/ui-extensions-react/point-of-sale";

/**
 * Smart Grid tile. Tapping it opens the redeem modal (pos.home.modal.render).
 * Enabled only when a customer is on the cart and the cart has items — points
 * belong to a customer, and a code needs a sale to apply to.
 */
function TileExtension() {
  const api = useApi("pos.home.tile.render");
  let cart = null;
  try {
    cart = useCartSubscription();
  } catch {
    // The cart API is unavailable on some POS versions: leave the tile enabled
    // and let the modal explain what is missing.
    cart = null;
  }

  const hasCustomer = Boolean(cart?.customer?.id);
  const hasItems = (cart?.lineItems?.length ?? 0) > 0;
  const ready = cart ? hasCustomer && hasItems : true;

  return (
    <Tile
      title="RewardHub"
      subtitle={cart ? (hasCustomer ? "Redeem points" : "Add a customer first") : "Redeem points"}
      enabled={ready}
      onPress={() => api.action.presentModal()}
    />
  );
}

export default reactExtension("pos.home.tile.render", () => <TileExtension />);
