import { createHash, randomUUID } from "node:crypto";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export interface Profile { userId: string; diet: Diet; allergens: string[] }
export interface Dish {
  id: string; restaurantId: string; price: number;
  food: "veg" | "egg" | "nonveg"; jain: boolean; allergens: string[];
}
export interface Line { dish: Dish; qty: number }
export interface Confirmation {
  id: string; userId: string; cartHash: string; total: number; expiresAt: number;
}

export class GuardrailError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const norm = (s: string) => s.trim().toLowerCase().replace(/s$/, "");

export function assertDishAllowed(p: Profile, d: Dish): void {
  const banned = new Set(p.allergens.map(norm));
  const hit = d.allergens.map(norm).find((a) => banned.has(a));
  if (hit) throw new GuardrailError("ALLERGEN", `Dish contains ${hit}`);

  const ok =
    p.diet === "nonveg" ? true :
    p.diet === "eggetarian" ? d.food === "veg" || d.food === "egg" :
    p.diet === "veg" ? d.food === "veg" :
    p.diet === "jain" ? d.food === "veg" && d.jain :
    false; // unknown diet: refuse
  if (!ok) throw new GuardrailError("DIET", `Dish is not ${p.diet}`);
}

export function checkCart(p: Profile, lines: Line[], isOpen: boolean): number {
  if (!lines.length) throw new GuardrailError("EMPTY_CART", "Cart is empty");
  if (!isOpen) throw new GuardrailError("CLOSED", "Restaurant is closed");
  const restaurant = lines[0].dish.restaurantId;
  return lines.reduce((sum, { dish, qty }) => {
    if (dish.restaurantId !== restaurant)
      throw new GuardrailError("MIXED_CART", "One restaurant per order");
    if (!Number.isInteger(qty) || qty < 1 || qty > 50)
      throw new GuardrailError("QTY", "Quantity must be 1 to 50");
    assertDishAllowed(p, dish);
    return sum + dish.price * qty;
  }, 0);
}

const hashCart = (lines: Line[]) =>
  createHash("sha256")
    .update(JSON.stringify(
      lines.map((l) => [l.dish.id, l.qty, l.dish.price]).sort((a, b) =>
        String(a[0]).localeCompare(String(b[0])))))
    .digest("hex");

export function preview(p: Profile, lines: Line[], isOpen: boolean, now = Date.now()) {
  const total = checkCart(p, lines, isOpen);
  const confirmation: Confirmation = {
    id: randomUUID(), userId: p.userId, cartHash: hashCart(lines),
    total, expiresAt: now + 5 * 60_000,
  };
  return { confirmation, needsExtraConfirmation: total > 2000 };
}

/** The caller must load `c` from the database, then mark it used and create
 *  the order in ONE transaction, so an id cannot be spent twice. */
export function assertCanPlace(
  p: Profile, lines: Line[], isOpen: boolean,
  c: Confirmation | undefined, highValueAck: boolean, now = Date.now(),
): void {
  if (!c || c.userId !== p.userId)
    throw new GuardrailError("NO_CONFIRMATION", "Preview the order first");
  if (now >= c.expiresAt)
    throw new GuardrailError("EXPIRED", "Confirmation expired, preview again");
  const total = checkCart(p, lines, isOpen);
  if (hashCart(lines) !== c.cartHash)
    throw new GuardrailError("CART_CHANGED", "Cart changed, preview again");
  if (total > 2000 && !highValueAck)
    throw new GuardrailError("HIGH_VALUE", "Ask the user again: above ₹2,000");
}
