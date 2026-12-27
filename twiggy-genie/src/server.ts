import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Profile, Confirmation, Line, GuardrailError, assertDishAllowed, assertCanPlace, preview } from "./guardrails.js";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8"));
const restaurants: any[] = load("restaurants.json");
const dishes: any[] = load("dishes.json");

// In memory only: replace with Postgres before deploying.
type User = Profile & { city: string; budget: number; cart: Line[]; confirmations: Map<string, Confirmation> };
const users = new Map<string, User>();
const orders = new Map<string, { userId: string; placedAt: number; total: number; cancelled: boolean }>();

const fail = (code: string, msg: string): never => { throw new GuardrailError(code, msg); };
const isOpen = (u: User) => !!restaurants.find((r) => r.id === u.cart[0]?.dish.restaurantId)?.isOpen;
const cartView = (u: User) => ({
  items: u.cart.map((l: any) => ({ dishId: l.dish.id, name: l.dish.name, qty: l.qty, price: l.dish.price })),
  total: u.cart.reduce((s, l) => s + l.dish.price * l.qty, 0),
});
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
function myOrder(u: User, id: string) {
  const o = orders.get(id);
  if (!o || o.userId !== u.userId) return fail("NOT_FOUND", "No such order");
  const status = o.cancelled ? "CANCELLED" : STAGES[Math.min(4, Math.floor((Date.now() - o.placedAt) / 60000))];
  return { order: o, status };
}

function buildServer(u: User) {
  const server = new McpServer({ name: "twiggy", version: "0.1.0" });
  const tool = (name: string, description: string, input: any, output: any, run: (a: any) => object) =>
    server.registerTool(name, { description, inputSchema: input, outputSchema: output }, (async (a: any) => {
      try {
        const out: any = run(a);
        return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
      } catch (e: any) {
        return { isError: true, content: [{ type: "text", text: `${e.code ?? "ERROR"}: ${e.message}` }] };
      }
    }) as any);

  const list = z.array(z.record(z.any()));
  const cart = { items: list, total: z.number() };
  const status = { orderId: z.string(), status: z.string() };
  const orderId = { orderId: z.string() };

  tool("search_restaurants", "Search open restaurants in the user's city",
    { cuisine: z.string().optional(), minRating: z.number().optional(), maxEtaMin: z.number().optional() },
    { restaurants: list },
    (a) => ({ restaurants: restaurants
      .map((r) => ({ id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, isOpen: r.isOpen,
        etaMin: Math.max(0, ...dishes.filter((d) => d.restaurantId === r.id).map((d) => d.prepMin)) + r.distanceKm * 3 }))
      .filter((r) => r.isOpen && r.city.toLowerCase() === u.city.toLowerCase()
        && (!a.cuisine || r.cuisine.toLowerCase() === a.cuisine.toLowerCase())
        && r.rating >= (a.minRating ?? 0) && r.etaMin <= (a.maxEtaMin ?? Infinity)) }));

  tool("get_menu", "Dishes this user can eat at a restaurant", { restaurantId: z.string() }, { dishes: list },
    (a) => ({ dishes: dishes.filter((d) => {
      if (d.restaurantId !== a.restaurantId) return false;
      try { assertDishAllowed(u, d); return true; } catch { return false; }
    }) }));

  tool("add_to_cart", "Set a dish's quantity in the cart (0 removes it)",
    { dishId: z.string(), qty: z.number().int().min(0).max(50) }, cart,
    (a) => {
      const rest = u.cart.filter((l) => l.dish.id !== a.dishId);
      if (a.qty > 0) {
        const dish = dishes.find((d) => d.id === a.dishId) ?? fail("NOT_FOUND", "No such dish");
        assertDishAllowed(u, dish);
        const r = restaurants.find((x) => x.id === dish.restaurantId);
        if (!r?.isOpen) fail("CLOSED", "Restaurant is closed");
        if (rest.some((l) => l.dish.restaurantId !== dish.restaurantId)) fail("MIXED_CART", "One restaurant per order");
        rest.push({ dish, qty: a.qty });
      }
      u.cart = rest;
      return cartView(u);
    });

  tool("view_cart", "Show the cart", {}, cart, () => cartView(u));

  tool("preview_order", "Preview the cart. Show it to the user and wait for yes.", {},
    { ...cart, confirmationId: z.string(), expiresAt: z.number(), overBudget: z.boolean(), needsExtraConfirmation: z.boolean() },
    () => {
      const p = preview(u, u.cart, isOpen(u));
      u.confirmations.set(p.confirmation.id, p.confirmation);
      return { ...cartView(u), confirmationId: p.confirmation.id, expiresAt: p.confirmation.expiresAt,
        overBudget: p.confirmation.total > u.budget, needsExtraConfirmation: p.needsExtraConfirmation };
    });

  tool("place_order", "Place a previewed order after the user says yes",
    { confirmationId: z.string(), highValueConfirmed: z.boolean().optional() }, status,
    (a) => {
      const c = u.confirmations.get(a.confirmationId);
      assertCanPlace(u, u.cart, isOpen(u), c, a.highValueConfirmed === true);
      u.confirmations.delete(a.confirmationId); // single use
      const id = randomUUID();
      orders.set(id, { userId: u.userId, placedAt: Date.now(), total: c!.total, cancelled: false });
      u.cart = [];
      return { orderId: id, status: "PLACED" };
    });

  tool("track_order", "Order status", orderId, status,
    (a) => ({ orderId: a.orderId, status: myOrder(u, a.orderId).status }));

  tool("cancel_order", "Cancel before preparation starts", orderId, status,
    (a) => {
      const { order, status: s } = myOrder(u, a.orderId);
      if (s !== "PLACED" && s !== "ACCEPTED") fail("TOO_LATE", `Cannot cancel when ${s}`);
      order.cancelled = true;
      return { orderId: a.orderId, status: "CANCELLED" };
    });
  return server;
}

const app = express();
app.use(express.json());

const Body = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens: z.array(z.string()), city: z.string(), budget: z.number().positive(),
});
app.post("/api/eval/token", (req, res) => {
  const p = Body.safeParse(req.body);
  if (!p.success) return void res.status(400).json({ error: p.error.issues });
  const token = randomBytes(32).toString("hex");
  users.set(token, { userId: randomUUID(), ...p.data, cart: [], confirmations: new Map() } as User);
  res.json({ token });
});

app.post("/mcp", async (req, res) => {
  const u = users.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
  if (!u) return void res.status(401).json({ error: "Invalid token" });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await buildServer(u).connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all("/mcp", (_req, res) => void res.status(405).end());

app.listen(Number(process.env.PORT ?? 3000), () => console.log("Twiggy MCP running"));
