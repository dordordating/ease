import { readDigikalaProduct, searchDigikala, ShoppingLookupError, shoppingHostPermission } from "./shopping-digikala.js";
import { readSnappShopProduct, searchSnappShop, snappShopPermission } from "./shopping-snappshop.js";

export const shoppingPermissions = Object.freeze({ digikala: shoppingHostPermission, snappshop: snappShopPermission });

export function shoppingPermission(store) {
  return store === "snappshop" ? snappShopPermission : shoppingHostPermission;
}

export function readShoppingProduct({ store, productId }) {
  return store === "snappshop" ? readSnappShopProduct(productId) : readDigikalaProduct(productId);
}

export async function searchShopping(stores, query) {
  const responses = await Promise.allSettled(stores.map(store => store === "snappshop" ? searchSnappShop(query) : searchDigikala(query)));
  const lists = [];
  const failures = [];
  for (const [index, response] of responses.entries()) {
    const store = stores[index];
    if (response.status === "fulfilled") lists.push(response.value.map(product => ({ ...product, store })));
    else failures.push({ store, error: response.reason instanceof ShoppingLookupError ? response.reason.code : "shoppingUnavailable" });
  }
  const products = [];
  const length = Math.max(0, ...lists.map(list => list.length));
  for (let index = 0; index < length; index++) {
    for (const list of lists) if (list[index]) products.push(list[index]);
  }
  return { products, failures };
}
