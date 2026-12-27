"use strict";
var SOR = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/browser.ts
  var browser_exports = {};
  __export(browser_exports, {
    runExplainer: () => runExplainer
  });

  // src/calendar.ts
  function pad(n) {
    return String(n).padStart(2, "0");
  }
  function dayKey(t) {
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  function isBusinessDay(cal, t) {
    if (cal.weekend.includes(t.getUTCDay())) return false;
    if (cal.holidays.includes(dayKey(t))) return false;
    return true;
  }
  function atTime(base, hhmm) {
    const [h, m] = hhmm.split(":").map(Number);
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), h, m, 0, 0));
    return d;
  }
  function nextWindow(cal, from) {
    if (cal.cutoffs.length === 0 && cal.holidays.length === 0 && cal.weekend.length === 0) return from;
    let t = new Date(from.getTime());
    for (let guard = 0; guard < 400; guard++) {
      if (isBusinessDay(cal, t)) {
        const open = atTime(t, cal.openTime);
        if (t < open) return open;
        const last = cal.cutoffs.length ? atTime(t, cal.cutoffs[cal.cutoffs.length - 1]) : atTime(t, "23:59");
        if (t <= last) return t;
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
      } else {
        t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0, 0, 0));
      }
    }
    return t;
  }
  function cutoffDelaySec(cal, from) {
    const w = nextWindow(cal, from);
    return Math.max(0, Math.round((w.getTime() - from.getTime()) / 1e3));
  }

  // src/graph.ts
  function buildGraph(config) {
    const byId = /* @__PURE__ */ new Map();
    for (const n of config.nodes) {
      if (byId.has(n.id)) throw new Error(`duplicate node ${n.id}`);
      byId.set(n.id, n);
    }
    const outgoing = /* @__PURE__ */ new Map();
    const incoming = /* @__PURE__ */ new Map();
    for (const l of config.legs) {
      if (!byId.has(l.from)) throw new Error(`leg ${l.id}: unknown from ${l.from}`);
      if (!byId.has(l.to)) throw new Error(`leg ${l.id}: unknown to ${l.to}`);
      if (!config.calendars[l.calendar]) throw new Error(`leg ${l.id}: unknown calendar ${l.calendar}`);
      (outgoing.get(l.from) ?? outgoing.set(l.from, []).get(l.from)).push(l);
      (incoming.get(l.to) ?? incoming.set(l.to, []).get(l.to)).push(l);
    }
    return { config, byId, outgoing, incoming };
  }
  function graphDigest(config) {
    const SET_VALUED = /* @__PURE__ */ new Set(["deps", "holidays", "weekend"]);
    const stable = (v, key) => {
      if (Array.isArray(v)) {
        const mapped = v.map((x) => stable(x));
        if (key && SET_VALUED.has(key) && mapped.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
          return [...mapped].sort();
        }
        return mapped;
      }
      if (v && typeof v === "object") {
        const o = v;
        const out = {};
        for (const k of Object.keys(o).sort()) out[k] = stable(o[k], k);
        return out;
      }
      return v;
    };
    const canonical = JSON.stringify(
      stable({
        ...config,
        nodes: [...config.nodes].sort((a, b) => a.id.localeCompare(b.id)),
        legs: [...config.legs].sort((a, b) => a.id.localeCompare(b.id))
      })
    );
    const prime = 1099511628211n;
    const mask = (1n << 64n) - 1n;
    const fnv = (offset) => {
      let h = offset;
      for (let i = 0; i < canonical.length; i++) {
        h ^= BigInt(canonical.charCodeAt(i));
        h = h * prime & mask;
      }
      return h.toString(16).padStart(16, "0");
    };
    return fnv(1469598103934665603n) + fnv(14695981039346656037n);
  }
  function isEligible(node, owner) {
    if (node.eligible === false) return false;
    if (node.owner && owner && node.owner !== owner) return false;
    return true;
  }
  function tierBps(leg, amountNumeraire) {
    if (!leg.tiers || leg.tiers.length === 0) return leg.feeBps;
    for (const t of leg.tiers) {
      if (amountNumeraire <= BigInt(t.upToNumeraire)) return t.feeBps;
    }
    return leg.tiers[leg.tiers.length - 1].feeBps;
  }

  // fixtures/graph.ts
  var USD = "USD";
  var MXN = "MXN";
  var EUR = "EUR";
  var USDC = "USDC";
  var defaultGraphConfig = {
    version: "graph-2026-12-21.a",
    numeraireAsset: USD,
    numeraireScale: 2,
    assetScales: { USD: 2, MXN: 2, EUR: 2, USDC: 6 },
    // Same timestamped benchmark for every spread claim. USD/MXN 18.20, EUR/USD 1.0850.
    benchmarks: {
      USD: { rateToNumeraire: { num: "100", den: "100" } },
      MXN: { rateToNumeraire: { num: "100", den: "1820" } },
      EUR: { rateToNumeraire: { num: "10850", den: "10000" } },
      USDC: { rateToNumeraire: { num: "100", den: "100" } }
    },
    // Synthetic correlated-outage model. bankA-rail and bankB-rail are separate shared
    // dependencies; usd-clearing is shared by every fiat route, so its outage correlates them.
    outages: {
      "bankA-rail": { downProb: 8e-3 },
      "bankB-rail": { downProb: 0.012 },
      "bankC-rail": { downProb: 0.01 },
      "usd-clearing": { downProb: 3e-3 },
      "eur-clearing": { downProb: 8e-3 },
      "internal-usd": { downProb: 2e-3 },
      onrampX: { downProb: 3e-3 },
      offrampY: { downProb: 8e-3 },
      offrampZ: { downProb: 9e-3 },
      ethereum: { downProb: 6e-3 },
      solana: { downProb: 5e-3 },
      "mxn-psp": { downProb: 5e-3 }
    },
    calendars: {
      "US-FED": {
        id: "US-FED",
        timezone: "UTC",
        weekend: [0, 6],
        holidays: ["2026-01-01", "2026-07-04", "2026-12-25"],
        cutoffs: ["16:00"],
        openTime: "09:00"
      },
      "MX-SPEI": {
        id: "MX-SPEI",
        timezone: "UTC",
        weekend: [0, 6],
        holidays: ["2026-01-01", "2026-02-02", "2026-12-25"],
        cutoffs: ["17:00"],
        openTime: "09:00"
      },
      "CRYPTO-24": { id: "CRYPTO-24", timezone: "UTC", weekend: [], holidays: [], cutoffs: [], openTime: "00:00" },
      "EU-TARGET": {
        id: "EU-TARGET",
        timezone: "UTC",
        weekend: [0, 6],
        holidays: ["2026-01-01", "2026-12-25", "2026-12-26"],
        cutoffs: ["15:30"],
        openTime: "08:00"
      }
    },
    nodes: [
      { id: "usd-bankA", kind: "bank", location: "US-NY", asset: USD, owner: "tenant:acme" },
      { id: "usd-bankB", kind: "bank", location: "US-NY", asset: USD, owner: "tenant:acme" },
      { id: "usd-bankC", kind: "bank", location: "US-NY", asset: USD, owner: "tenant:acme" },
      { id: "usdc-eth", kind: "chain", location: "US", asset: USDC },
      { id: "usdc-sol", kind: "chain", location: "US", asset: USDC },
      { id: "eur-bankC", kind: "bank", location: "EU-FRA", asset: EUR, owner: "tenant:acme" },
      { id: "mxn-bankA", kind: "bank", location: "MX-CDMX", asset: MXN, owner: "tenant:acme" },
      { id: "mxn-bankB", kind: "bank", location: "MX-CDMX", asset: MXN, owner: "tenant:acme" },
      { id: "mxn-bankC", kind: "bank", location: "MX-CDMX", asset: MXN, owner: "tenant:acme" }
    ],
    legs: [
      // --- overlapping USD->MXN bank corridors ---
      {
        id: "L3-bankA-direct",
        from: "usd-bankA",
        to: "mxn-bankA",
        rail: "fx-direct",
        provider: "bankA",
        calendar: "US-FED",
        rate: { num: "1822", den: "100" },
        // 18.22 MXN per USD
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "40",
        feeBps: 3,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "500000",
        quoteType: "firm",
        quoteTtlSec: 3600,
        durationSec: 480,
        jitterSec: 60,
        finality: "minutes",
        capacityNumeraire: "300000",
        deps: ["bankA-rail", "usd-clearing"]
      },
      {
        id: "L4-bankB-direct",
        from: "usd-bankB",
        to: "mxn-bankB",
        rail: "fx-direct",
        provider: "bankB",
        calendar: "US-FED",
        rate: { num: "1826", den: "100" },
        // better rate, higher fixed fee
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "250",
        feeBps: 2,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "200000",
        quoteType: "firm",
        quoteTtlSec: 3600,
        durationSec: 1500,
        jitterSec: 300,
        finality: "minutes",
        capacityNumeraire: "120000",
        deps: ["bankB-rail", "usd-clearing"]
      },
      // cross-bank legs: same providers, different beneficiary (shared dependency demo)
      {
        id: "L9-bankA-to-B",
        from: "usd-bankA",
        to: "mxn-bankB",
        rail: "fx-direct",
        provider: "bankA",
        calendar: "US-FED",
        rate: { num: "1824", den: "100" },
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "80",
        feeBps: 4,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "300000",
        quoteType: "firm",
        quoteTtlSec: 3600,
        durationSec: 900,
        jitterSec: 120,
        finality: "minutes",
        capacityNumeraire: "250000",
        deps: ["bankA-rail", "usd-clearing"]
      },
      {
        id: "L10-bankB-to-A",
        from: "usd-bankB",
        to: "mxn-bankA",
        rail: "fx-direct",
        provider: "bankB",
        calendar: "US-FED",
        rate: { num: "1824", den: "100" },
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "150",
        feeBps: 3,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "200000",
        quoteType: "indicative",
        quoteTtlSec: 3600,
        durationSec: 1200,
        jitterSec: 180,
        finality: "minutes",
        capacityNumeraire: "90000",
        deps: ["bankB-rail", "usd-clearing"]
      },
      // --- Ethereum on/off ramp ---
      {
        id: "L1-onramp-eth",
        from: "usd-bankA",
        to: "usdc-eth",
        rail: "onramp",
        provider: "onrampX",
        network: "ethereum",
        calendar: "CRYPTO-24",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "30",
        feeBps: 8,
        minAmountNumeraire: "500",
        maxAmountNumeraire: "100000",
        quoteType: "firm",
        quoteTtlSec: 30,
        durationSec: 90,
        jitterSec: 20,
        finality: "seconds",
        capacityNumeraire: "200000",
        deps: ["onrampX", "ethereum"]
      },
      {
        id: "L2-offramp-eth-mxn",
        from: "usdc-eth",
        to: "mxn-bankA",
        rail: "offramp",
        provider: "offrampY",
        network: "ethereum",
        calendar: "CRYPTO-24",
        rate: { num: "1826", den: "100" },
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "80",
        feeBps: 10,
        minAmountNumeraire: "500",
        maxAmountNumeraire: "100000",
        quoteType: "firm",
        quoteTtlSec: 600,
        durationSec: 240,
        jitterSec: 60,
        finality: "minutes",
        capacityNumeraire: "150000",
        deps: ["offrampY", "ethereum", "mxn-psp"]
      },
      // --- Solana on/off ramp (existing support, no new integration) ---
      {
        id: "L6-onramp-sol",
        from: "usd-bankB",
        to: "usdc-sol",
        rail: "onramp",
        provider: "onrampX",
        network: "solana",
        calendar: "CRYPTO-24",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "20",
        feeBps: 6,
        minAmountNumeraire: "500",
        maxAmountNumeraire: "80000",
        quoteType: "firm",
        quoteTtlSec: 30,
        durationSec: 45,
        jitterSec: 10,
        finality: "seconds",
        capacityNumeraire: "120000",
        deps: ["onrampX", "solana"]
      },
      {
        id: "L5-offramp-sol-mxn",
        from: "usdc-sol",
        to: "mxn-bankB",
        rail: "offramp",
        provider: "offrampZ",
        network: "solana",
        calendar: "CRYPTO-24",
        rate: { num: "1818", den: "100" },
        benchmarkRate: { num: "1820", den: "100" },
        fixedFeeNumeraire: "60",
        feeBps: 12,
        minAmountNumeraire: "500",
        maxAmountNumeraire: "80000",
        quoteType: "firm",
        quoteTtlSec: 600,
        durationSec: 180,
        jitterSec: 40,
        finality: "minutes",
        capacityNumeraire: "90000",
        deps: ["offrampZ", "solana", "mxn-psp"]
      },
      // --- disjoint FX corridor via EUR ---
      {
        id: "L7-usd-eur",
        from: "usd-bankC",
        to: "eur-bankC",
        rail: "fx-direct",
        provider: "bankC",
        calendar: "EU-TARGET",
        rate: { num: "92", den: "100" },
        // 0.92 EUR per USD
        benchmarkRate: { num: "925", den: "1000" },
        fixedFeeNumeraire: "60",
        feeBps: 4,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "400000",
        quoteType: "firm",
        quoteTtlSec: 3600,
        durationSec: 7200,
        jitterSec: 1800,
        finality: "next_business_day",
        capacityNumeraire: "200000",
        deps: ["bankC-rail", "eur-clearing"]
      },
      {
        id: "L8-eur-mxn",
        from: "eur-bankC",
        to: "mxn-bankC",
        rail: "fx-direct",
        provider: "bankC",
        calendar: "EU-TARGET",
        rate: { num: "1978", den: "100" },
        // 19.78 MXN per EUR
        benchmarkRate: { num: "1970", den: "100" },
        fixedFeeNumeraire: "80",
        feeBps: 5,
        minAmountNumeraire: "1000",
        maxAmountNumeraire: "400000",
        quoteType: "firm",
        quoteTtlSec: 86400,
        durationSec: 3600,
        jitterSec: 600,
        finality: "minutes",
        capacityNumeraire: "150000",
        deps: ["bankC-rail", "mxn-psp"]
      },
      // --- domestic MXN payout rails so a cross-bank route can finish at the destination ---
      {
        id: "L11-mxnB-to-A",
        from: "mxn-bankB",
        to: "mxn-bankA",
        rail: "domestic-mxn",
        provider: "pspMX",
        calendar: "MX-SPEI",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "10",
        feeBps: 1,
        minAmountNumeraire: "100",
        maxAmountNumeraire: "400000",
        quoteType: "firm",
        quoteTtlSec: 7200,
        durationSec: 120,
        jitterSec: 30,
        finality: "minutes",
        capacityNumeraire: "200000",
        deps: ["mxn-psp"]
      },
      {
        id: "L12-mxnA-to-B",
        from: "mxn-bankA",
        to: "mxn-bankB",
        rail: "domestic-mxn",
        provider: "pspMX",
        calendar: "MX-SPEI",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "10",
        feeBps: 1,
        minAmountNumeraire: "100",
        maxAmountNumeraire: "400000",
        quoteType: "firm",
        quoteTtlSec: 86400,
        durationSec: 120,
        jitterSec: 30,
        finality: "minutes",
        capacityNumeraire: "200000",
        deps: ["mxn-psp"]
      },
      {
        id: "L13-mxnC-to-A",
        from: "mxn-bankC",
        to: "mxn-bankA",
        rail: "domestic-mxn",
        provider: "pspMX",
        calendar: "MX-SPEI",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "10",
        feeBps: 1,
        minAmountNumeraire: "100",
        maxAmountNumeraire: "400000",
        quoteType: "firm",
        quoteTtlSec: 86400,
        durationSec: 120,
        jitterSec: 30,
        finality: "minutes",
        capacityNumeraire: "200000",
        deps: ["mxn-psp"]
      }
    ]
  };
  function addSyntheticBank(config, id = "bankD") {
    const copy = JSON.parse(JSON.stringify(config));
    copy.version = config.version + "+" + id;
    copy.nodes.push({ id: `usd-${id}`, kind: "bank", location: "US-NY", asset: USD, owner: "tenant:acme" });
    copy.nodes.push({ id: `mxn-${id}`, kind: "bank", location: "MX-CDMX", asset: MXN, owner: "tenant:acme" });
    for (const src of ["usd-bankA", "usd-bankB"]) {
      if (!copy.nodes.some((n) => n.id === src)) continue;
      copy.legs.push({
        id: `L-fund-${src}-${id}`,
        from: src,
        to: `usd-${id}`,
        rail: "internal-usd",
        provider: "internal",
        calendar: "US-FED",
        rate: { num: "100", den: "100" },
        benchmarkRate: { num: "100", den: "100" },
        fixedFeeNumeraire: "5",
        feeBps: 0,
        minAmountNumeraire: "100",
        maxAmountNumeraire: "500000",
        quoteType: "firm",
        quoteTtlSec: 86400,
        durationSec: 60,
        jitterSec: 15,
        finality: "minutes",
        capacityNumeraire: "500000",
        deps: ["internal-usd"]
      });
    }
    copy.legs.push({
      id: `L-new-${id}-direct`,
      from: `usd-${id}`,
      to: `mxn-${id}`,
      rail: "fx-direct",
      provider: id,
      calendar: "US-FED",
      rate: { num: "1828", den: "100" },
      benchmarkRate: { num: "1820", den: "100" },
      fixedFeeNumeraire: "40",
      feeBps: 1,
      minAmountNumeraire: "1000",
      maxAmountNumeraire: "300000",
      quoteType: "firm",
      quoteTtlSec: 86400,
      durationSec: 240,
      jitterSec: 40,
      finality: "minutes",
      capacityNumeraire: "300000",
      deps: [`${id}-rail`, "usd-clearing"]
    });
    copy.legs.push({
      id: `L-dom-${id}-to-A`,
      from: `mxn-${id}`,
      to: "mxn-bankA",
      rail: "domestic-mxn",
      provider: "pspMX",
      calendar: "MX-SPEI",
      rate: { num: "100", den: "100" },
      benchmarkRate: { num: "100", den: "100" },
      fixedFeeNumeraire: "10",
      feeBps: 1,
      minAmountNumeraire: "100",
      maxAmountNumeraire: "400000",
      quoteType: "firm",
      quoteTtlSec: 86400,
      durationSec: 120,
      jitterSec: 30,
      finality: "minutes",
      capacityNumeraire: "200000",
      deps: ["mxn-psp"]
    });
    return copy;
  }

  // src/money.ts
  function pow10(n) {
    return 10n ** BigInt(n);
  }
  function parseAmount(a) {
    if (!/^-?\d+$/.test(a.atoms)) throw new Error(`atoms not an integer string: ${a.atoms}`);
    return BigInt(a.atoms);
  }
  function makeAmount(assetId, atoms, scale) {
    return { assetId, atoms: atoms.toString(), scale };
  }
  function formatAmount(a) {
    const neg = a.atoms.startsWith("-");
    const digits = (neg ? a.atoms.slice(1) : a.atoms).padStart(a.scale + 1, "0");
    const whole = digits.slice(0, digits.length - a.scale) || "0";
    const frac = a.scale > 0 ? "." + digits.slice(digits.length - a.scale) : "";
    return `${neg ? "-" : ""}${whole}${frac} ${a.assetId}`;
  }
  function rate(num, den = 1n) {
    return { num: BigInt(num), den: BigInt(den) };
  }
  function roundDiv(n, d, mode) {
    if (d === 0n) throw new Error("division by zero");
    const neg = n < 0n !== d < 0n;
    const an = n < 0n ? -n : n;
    const ad = d < 0n ? -d : d;
    let q = an / ad;
    const r = an % ad;
    if (r === 0n) return neg ? -q : q;
    const twice = 2n * r;
    if (mode === "floor") {
      if (neg) q = q + 1n;
    } else if (twice > ad) {
      q = q + 1n;
    } else if (twice === ad) {
      if (mode === "half-up") q = q + 1n;
      else if (q % 2n === 1n) q = q + 1n;
    }
    return neg ? -q : q;
  }
  function convert(base, r, targetAssetId, targetScale, mode = "half-even") {
    const baseAtoms = parseAmount(base);
    const num = baseAtoms * r.num;
    const den = pow10(base.scale) * r.den;
    const scaledNum = num * pow10(targetScale);
    const atoms = roundDiv(scaledNum, den, mode);
    return makeAmount(targetAssetId, atoms, targetScale);
  }
  function scaleAmount(a, r, mode = "half-even") {
    const n = parseAmount(a) * r.num;
    const d = r.den;
    return makeAmount(a.assetId, roundDiv(n, d, mode), a.scale);
  }
  function addAmounts(a, b) {
    if (a.assetId !== b.assetId) throw new Error(`asset mismatch ${a.assetId} vs ${b.assetId}`);
    const scale = Math.max(a.scale, b.scale);
    const av = parseAmount(a) * pow10(scale - a.scale);
    const bv = parseAmount(b) * pow10(scale - b.scale);
    return makeAmount(a.assetId, av + bv, scale);
  }
  function cmpAmounts(a, b) {
    if (a.assetId !== b.assetId) throw new Error("asset mismatch");
    const scale = Math.max(a.scale, b.scale);
    const av = parseAmount(a) * pow10(scale - a.scale);
    const bv = parseAmount(b) * pow10(scale - b.scale);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  function valueInNumeraire(a, r, numeraireScale = 2) {
    const atoms = parseAmount(a) * r.num * pow10(numeraireScale);
    const den = pow10(a.scale) * r.den;
    return roundDiv(atoms, den, "half-even");
  }

  // src/solver-exact.ts
  function enumeratePaths(graph, sourceId, destId, maxHops, opts = {}) {
    const paths = [];
    let expansions = 0;
    let truncated = false;
    const maxPaths = opts.maxPaths ?? 1e5;
    const dest = graph.byId.get(destId);
    if (!dest || !isEligible(dest, opts.owner)) return { paths, expansions, truncated };
    const walk = (nodeId, visited, path) => {
      if (path.length >= maxHops) return;
      for (const leg of graph.outgoing.get(nodeId) ?? []) {
        expansions++;
        if (expansions > 2e6) {
          truncated = true;
          return;
        }
        const next = graph.byId.get(leg.to);
        if (!isEligible(next, opts.owner)) continue;
        if (visited.has(leg.to)) continue;
        const newPath = [...path, leg];
        if (leg.to === destId) {
          paths.push(newPath);
          if (paths.length >= maxPaths) {
            truncated = true;
            return;
          }
        } else {
          visited.add(leg.to);
          walk(leg.to, visited, newPath);
          visited.delete(leg.to);
        }
      }
    };
    walk(sourceId, /* @__PURE__ */ new Set([sourceId]), []);
    return { paths, expansions, truncated };
  }

  // src/evaluate.ts
  function assetScale(cfg, asset) {
    const s = cfg.assetScales[asset];
    if (s === void 0) throw new Error(`no scale for asset ${asset}`);
    return s;
  }
  function benchRate(cfg, asset) {
    const b = cfg.benchmarks[asset];
    if (!b) throw new Error(`no benchmark for asset ${asset}`);
    return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den));
  }
  function ceilDiv(n, d) {
    if (d <= 0n) throw new Error("ceilDiv: non-positive denominator");
    const q = n / d;
    const r = n % d;
    return r === 0n ? q : q + 1n;
  }
  function fixedFeeInFrom(cfg, leg, fromAsset) {
    const b = benchRate(cfg, fromAsset);
    const scale = assetScale(cfg, fromAsset);
    const num = BigInt(leg.fixedFeeNumeraire) * b.den * pow10(scale);
    const den = b.num * pow10(cfg.numeraireScale);
    return makeAmount(fromAsset, ceilDiv(num, den), scale);
  }
  function legFee(cfg, leg, fromAsset, input) {
    const fixed = fixedFeeInFrom(cfg, leg, fromAsset);
    const bps = BigInt(tierBps(leg, valueInNumeraire(input, benchRate(cfg, fromAsset), cfg.numeraireScale)));
    const prop = scaleAmount(input, rate(bps, 10000n));
    return addAmounts(fixed, prop);
  }
  function forwardLeg(cfg, leg, fromAsset, input) {
    const fee = legFee(cfg, leg, fromAsset, input);
    const net = addAmounts(input, makeAmount(fromAsset, -parseAmount(fee), fee.scale));
    const toNode = cfg.nodes.find((n) => n.id === leg.to);
    const credit = convert(net, rate(BigInt(leg.rate.num), BigInt(leg.rate.den)), toNode.asset, assetScale(cfg, toNode.asset));
    return { credit, fee };
  }
  function reverseLeg(cfg, leg, desired) {
    const fromNode = cfg.nodes.find((n) => n.id === leg.from);
    const toNode = cfg.nodes.find((n) => n.id === leg.to);
    const fromScale = assetScale(cfg, fromNode.asset);
    const toScale = assetScale(cfg, toNode.asset);
    const rnum = BigInt(leg.rate.num);
    const rden = BigInt(leg.rate.den);
    const netFrom = ceilDiv(parseAmount(desired) * rden * pow10(fromScale), rnum * pow10(toScale));
    const net = makeAmount(fromNode.asset, netFrom, fromScale);
    const fixed = fixedFeeInFrom(cfg, leg, fromNode.asset);
    let bps = BigInt(tierBps(leg, valueInNumeraire(net, benchRate(cfg, fromNode.asset), cfg.numeraireScale)));
    let inputAtoms = 0n;
    for (let i = 0; i < 8; i++) {
      const sum = addAmounts(net, fixed);
      inputAtoms = ceilDiv(parseAmount(sum) * 10000n, 10000n - bps);
      const next = BigInt(tierBps(leg, valueInNumeraire(makeAmount(fromNode.asset, inputAtoms, fromScale), benchRate(cfg, fromNode.asset), cfg.numeraireScale)));
      if (next === bps) break;
      bps = next;
    }
    return makeAmount(fromNode.asset, inputAtoms, fromScale);
  }
  function legReliability(leg) {
    const base = leg.finality === "instant" ? 0.999 : leg.finality === "seconds" ? 0.997 : leg.finality === "minutes" ? 0.99 : 0.97;
    return leg.quoteType === "firm" ? base : base - 0.02;
  }
  function pathSuccessProb(cfg, legs) {
    const deps = /* @__PURE__ */ new Set();
    for (const l of legs) for (const d of l.deps) deps.add(d);
    let p = 1;
    for (const d of deps) p *= 1 - (cfg.outages[d]?.downProb ?? 0);
    for (const l of legs) p *= legReliability(l);
    return Math.max(0, Math.min(1, p));
  }
  function evaluatePath(cfg, legs, req, policy) {
    const reasons = [];
    const asOf = new Date(req.asOf);
    const sourceNode = cfg.nodes.find((n) => n.id === req.sourceAccountId);
    const destNode = cfg.nodes.find((n) => n.id === req.destinationId);
    if (!sourceNode || !destNode) throw new Error("source/destination node missing");
    for (let i = 1; i < legs.length; i++) if (legs[i - 1].to !== legs[i].from) reasons.push(`leg ${legs[i].id} does not connect`);
    let debit;
    if (req.promise.kind === "fixed_debit") {
      debit = req.promise.exactDebit;
    } else {
      let cur2 = req.promise.promisedCredit;
      for (let i = legs.length - 1; i >= 0; i--) cur2 = reverseLeg(cfg, legs[i], cur2);
      debit = cur2;
    }
    const schedule = [];
    let feesNumeraire = 0n;
    let cur = debit;
    let startSec = 0;
    for (const leg of legs) {
      const fromAsset = cur.assetId;
      const val = valueInNumeraire(cur, benchRate(cfg, fromAsset), cfg.numeraireScale);
      if (val < BigInt(leg.minAmountNumeraire)) reasons.push(`leg ${leg.id} input below minimum`);
      if (val > BigInt(leg.maxAmountNumeraire)) reasons.push(`leg ${leg.id} input above maximum`);
      if (val > BigInt(leg.capacityNumeraire)) reasons.push(`leg ${leg.id} capacity ${leg.capacityNumeraire} below input ${val}`);
      if (leg.eligibleDestinationOwners && req.owner && !leg.eligibleDestinationOwners.includes(req.owner)) {
        reasons.push(`leg ${leg.id} is not eligible for destination owner ${req.owner}`);
      }
      const cal = cfg.calendars[leg.calendar];
      const startAt = new Date(asOf.getTime() + startSec * 1e3);
      const delay = cal ? cutoffDelaySec(cal, startAt) : 0;
      if (startSec + delay >= leg.quoteTtlSec) reasons.push(`leg ${leg.id} quote expires at ${leg.quoteTtlSec}s before the leg starts at ${startSec + delay}s`);
      const { credit: credit2, fee } = forwardLeg(cfg, leg, fromAsset, cur);
      const legExpected = delay + leg.durationSec;
      const legP95 = delay + leg.durationSec + leg.jitterSec;
      const net = addAmounts(cur, makeAmount(fromAsset, -parseAmount(fee), fee.scale));
      const fxCostNumeraire = valueInNumeraire(net, benchRate(cfg, fromAsset), cfg.numeraireScale) - valueInNumeraire(credit2, benchRate(cfg, credit2.assetId), cfg.numeraireScale);
      feesNumeraire += valueInNumeraire(fee, benchRate(cfg, fromAsset), cfg.numeraireScale);
      schedule.push({ legId: leg.id, startSec, expectedSec: legExpected, p95Sec: legP95, fee, debit: cur, credit: credit2, fxSpreadCostNumeraire: fxCostNumeraire });
      startSec += legExpected;
      cur = credit2;
    }
    const credit = cur;
    if (req.promise.kind === "fixed_payout") {
      if (credit.assetId !== req.promise.promisedCredit.assetId) {
        reasons.push(`destination asset ${credit.assetId} does not match promised credit asset ${req.promise.promisedCredit.assetId}`);
      } else if (cmpAmounts(credit, req.promise.promisedCredit) < 0) {
        reasons.push(`credit ${formatAmount(credit)} below promised ${formatAmount(req.promise.promisedCredit)}`);
      }
    }
    if (req.promise.kind === "fixed_debit") {
      if (req.promise.promisedCredit && req.promise.minDelivery && req.promise.promisedCredit.assetId !== req.promise.minDelivery.assetId) {
        reasons.push(`promised credit asset ${req.promise.promisedCredit.assetId} does not match min delivery asset ${req.promise.minDelivery.assetId}`);
      }
      if (req.promise.promisedCredit && credit.assetId === req.promise.promisedCredit.assetId && cmpAmounts(credit, req.promise.promisedCredit) < 0) {
        reasons.push(`credit ${formatAmount(credit)} below promised ${formatAmount(req.promise.promisedCredit)}`);
      }
      if (req.promise.minDelivery) {
        if (credit.assetId !== req.promise.minDelivery.assetId) reasons.push(`destination asset ${credit.assetId} does not match promise asset ${req.promise.minDelivery.assetId}`);
        else if (cmpAmounts(credit, req.promise.minDelivery) < 0) reasons.push(`credit ${formatAmount(credit)} below min delivery ${formatAmount(req.promise.minDelivery)}`);
      }
    }
    if (req.promise.kind === "fixed_payout" && req.promise.maxDebit && cmpAmounts(debit, req.promise.maxDebit) > 0) {
      reasons.push(`required debit ${formatAmount(debit)} exceeds max ${formatAmount(req.promise.maxDebit)}`);
    }
    if (req.promise.kind === "fixed_debit") {
      if (!req.promise.minDelivery) reasons.push("fixed_debit promise requires a minDelivery");
      if (req.promise.maxDebit && cmpAmounts(req.promise.exactDebit, req.promise.maxDebit) > 0) {
        reasons.push(`exactDebit ${formatAmount(req.promise.exactDebit)} exceeds maxDebit ${formatAmount(req.promise.maxDebit)}`);
      }
    }
    const expectedDurationSec = schedule.reduce((a, s) => a + s.expectedSec, 0);
    const p95DurationSec = schedule.reduce((a, s) => a + s.p95Sec, 0);
    const deadlineMs = new Date(req.deadline).getTime();
    const remainingSec = (deadlineMs - asOf.getTime()) / 1e3;
    const successProb = pathSuccessProb(cfg, legs);
    let onTimeProbability = successProb;
    if (p95DurationSec > remainingSec) {
      onTimeProbability = expectedDurationSec <= remainingSec ? successProb * 0.5 : 0;
      if (policy.hardDeadline) reasons.push(`p95 ${p95DurationSec}s exceeds deadline window ${remainingSec}s`);
    }
    const customerDebitValue = valueInNumeraire(debit, benchRate(cfg, debit.assetId), cfg.numeraireScale);
    const promisedCreditValue = valueInNumeraire(req.promise.promisedCredit, benchRate(cfg, req.promise.promisedCredit.assetId), cfg.numeraireScale);
    const recipientCreditValue = valueInNumeraire(credit, benchRate(cfg, credit.assetId), cfg.numeraireScale);
    const customerRevenue = customerDebitValue - recipientCreditValue;
    const gasNumeraire = BigInt(legs.filter((l) => l.network).length) * 5n;
    const fundingNumeraire = customerDebitValue * 800n * BigInt(expectedDurationSec) / (10000n * 86400n);
    const expectedLossNumeraire = customerDebitValue * 10n * BigInt(Math.round((1 - successProb) * 1e6)) / (10000n * 1000000n);
    const processorCost = feesNumeraire + gasNumeraire + fundingNumeraire + expectedLossNumeraire;
    const contribution = customerRevenue - processorCost;
    const fxSpreadNumeraire = schedule.reduce((a, s) => a + s.fxSpreadCostNumeraire, 0n);
    const allInCost = processorCost + fxSpreadNumeraire;
    const fxSpreadBps = customerDebitValue > 0n ? Math.round(Number(fxSpreadNumeraire) * 1e4 / Number(customerDebitValue)) : 0;
    const routeRate = routeEffectiveRate(debit, credit);
    void routeRate;
    if (customerDebitValue > 0n && allInCost * 10000n > BigInt(policy.maxAllInCostBps) * customerDebitValue) {
      reasons.push(`all-in cost ${allInCost} exceeds cap ${policy.maxAllInCostBps} bps of debit value`);
    }
    if (fxSpreadBps > policy.fxSpreadCapBps) reasons.push(`FX spread ${fxSpreadBps}bps exceeds cap ${policy.fxSpreadCapBps}bps`);
    return {
      pathIds: legs.map((l) => l.id),
      legs,
      feasible: reasons.length === 0,
      infeasibleReasons: reasons,
      debit,
      credit,
      feesNumeraire,
      gasNumeraire,
      fundingNumeraire,
      expectedLossNumeraire,
      processorCostNumeraire: processorCost,
      customerDebitValueNumeraire: customerDebitValue,
      promisedCreditValueNumeraire: promisedCreditValue,
      customerRevenueNumeraire: customerRevenue,
      contributionNumeraire: contribution,
      fxSpreadNumeraire,
      allInCostNumeraire: allInCost,
      fxSpreadBps,
      expectedDurationSec,
      p95DurationSec,
      onTimeProbability,
      deps: [...new Set(legs.flatMap((l) => l.deps))],
      bindingRule: "",
      schedule
    };
  }
  function routeEffectiveRate(debit, credit) {
    if (parseAmount(debit) === 0n) return 0;
    const debitUnits = Number(parseAmount(debit)) / 10 ** debit.scale;
    const creditUnits = Number(parseAmount(credit)) / 10 ** credit.scale;
    return creditUnits / debitUnits;
  }

  // src/solver-label.ts
  function dominates(a, b, mode) {
    if (a.node !== b.node) return false;
    if (a.amount.assetId !== b.amount.assetId) return false;
    const base = a.costNumeraire <= b.costNumeraire && a.expectedSec <= b.expectedSec && a.p95Sec <= b.p95Sec && a.logProb >= b.logProb;
    if (mode === "none") return base;
    if (mode === "equal") {
      if (a.deps.size !== b.deps.size || [...a.deps].some((d) => !b.deps.has(d))) return false;
      if (a.legs.length !== b.legs.length || a.legs.some((l, i) => l.to !== b.legs[i].to)) return false;
      return base && parseAmount(a.amount) === parseAmount(b.amount);
    }
    return base && parseAmount(a.amount) >= parseAmount(b.amount);
  }
  function labelSetting(graph, sourceId, destId, initialAmount, maxHops, opts = {}) {
    const cfg = graph.config;
    if (opts.asOfMs === void 0) throw new Error("labelSetting requires asOfMs so cutoffs never read the wall clock");
    const asOfMs = opts.asOfMs;
    const maxExpansions = opts.maxExpansions ?? 2e4;
    const dominanceAmount = opts.dominanceAmount ?? "equal";
    const dest = graph.byId.get(destId);
    const paths = [];
    if (!dest || !isEligible(dest, opts.owner)) return { paths, expansions: 0, pruned: 0, truncated: false };
    const start = {
      node: sourceId,
      legs: [],
      amount: initialAmount,
      costNumeraire: 0n,
      expectedSec: 0,
      p95Sec: 0,
      logProb: 0,
      deps: /* @__PURE__ */ new Set()
    };
    const debitValue = valueInNumeraire(initialAmount, rate(BigInt(cfg.benchmarks[initialAmount.assetId].rateToNumeraire.num), BigInt(cfg.benchmarks[initialAmount.assetId].rateToNumeraire.den)), cfg.numeraireScale);
    const labelsByNode = /* @__PURE__ */ new Map();
    labelsByNode.set(sourceId, [start]);
    const queue = [start];
    let expansions = 0;
    let pruned = 0;
    let truncated = false;
    while (queue.length > 0) {
      const label = queue.shift();
      if (label.legs.length >= maxHops) continue;
      for (const leg of graph.outgoing.get(label.node) ?? []) {
        expansions++;
        if (expansions > maxExpansions) {
          truncated = true;
          break;
        }
        const nextNode = graph.byId.get(leg.to);
        if (leg.to === sourceId || opts.allowIndicative === false && leg.quoteType !== "firm" || !isEligible(nextNode, opts.owner)) continue;
        if (leg.eligibleDestinationOwners && opts.owner && !leg.eligibleDestinationOwners.includes(opts.owner)) continue;
        if (label.legs.some((l) => l.to === leg.to)) continue;
        const bench = cfg.benchmarks[label.amount.assetId];
        const val = valueInNumeraire(label.amount, rate(BigInt(bench.rateToNumeraire.num), BigInt(bench.rateToNumeraire.den)), cfg.numeraireScale);
        if (val < BigInt(leg.minAmountNumeraire) || val > BigInt(leg.maxAmountNumeraire)) continue;
        if (val > BigInt(leg.capacityNumeraire)) continue;
        const cal = cfg.calendars[leg.calendar];
        const startAt = new Date(asOfMs + label.expectedSec * 1e3);
        const delay = cal ? cutoffDelaySec(cal, startAt) : 0;
        if (label.expectedSec + delay >= leg.quoteTtlSec) continue;
        const { credit, fee } = forwardLeg(cfg, leg, label.amount.assetId, label.amount);
        const expectedSec = label.expectedSec + delay + leg.durationSec;
        const p95Sec = label.p95Sec + delay + leg.durationSec + leg.jitterSec;
        if (opts.hardDeadline !== false && opts.deadlineSec !== void 0 && p95Sec > opts.deadlineSec) continue;
        const reliability = leg.finality === "instant" ? 0.999 : leg.finality === "seconds" ? 0.997 : leg.finality === "minutes" ? 0.99 : 0.97;
        const newDeps = leg.deps.filter((d) => !label.deps.has(d));
        const depPenalty = newDeps.reduce((acc, d) => acc * (1 - (cfg.outages[d]?.downProb ?? 0)), 1);
        const logProb = label.logProb + Math.log((leg.quoteType === "firm" ? reliability : reliability - 0.02) * depPenalty);
        const next = {
          node: leg.to,
          legs: [...label.legs, leg],
          amount: credit,
          costNumeraire: label.costNumeraire + valueInNumeraire(fee, rate(BigInt(cfg.benchmarks[fee.assetId].rateToNumeraire.num), BigInt(cfg.benchmarks[fee.assetId].rateToNumeraire.den)), cfg.numeraireScale) + (leg.network ? 5n : 0n) + debitValue * 800n * BigInt(delay + leg.durationSec) / (10000n * 86400n),
          expectedSec,
          p95Sec,
          logProb,
          deps: /* @__PURE__ */ new Set([...label.deps, ...leg.deps])
        };
        const existing = labelsByNode.get(leg.to) ?? [];
        if (existing.some((e) => dominates(e, next, dominanceAmount))) {
          pruned++;
          continue;
        }
        const kept = existing.filter((e) => !dominates(next, e, dominanceAmount));
        kept.push(next);
        labelsByNode.set(leg.to, kept);
        if (leg.to === destId) {
          paths.push(next.legs);
        } else {
          queue.push(next);
        }
      }
      if (truncated) break;
    }
    return { paths, expansions, pruned, truncated };
  }

  // src/policy.ts
  var DEFAULT_POLICY = {
    version: "policy-2026-12-21.1",
    tier: "standard",
    objectiveOrder: "safety_then_ontime_then_cost_then_speed",
    maxHops: 4,
    hardDeadline: true,
    minOnTimeProbability: 0.95,
    allowIndicative: false,
    fxSpreadCapBps: 40,
    maxAllInCostBps: 120,
    algorithm: "exact",
    maxLabelExpansions: 2e4,
    allowBackup: true,
    maxAttempts: 3,
    reserveCapacityAtomically: true,
    usePredictions: false,
    predictionFallbackDeterministic: true,
    uncertainty: "conservative",
    declineIfEvidenceWeak: true
  };
  function betterThan(a, b, order) {
    if (a.feasible !== b.feasible) return a.feasible;
    const seq = order === "safety_then_cost_then_ontime_then_speed" ? ["cost", "ontime", "speed"] : order === "safety_then_contribution_then_ontime" ? ["contribution", "ontime", "speed"] : ["ontime", "cost", "speed"];
    for (const k of seq) {
      if (k === "ontime") {
        if (a.onTimeProbability !== b.onTimeProbability) return a.onTimeProbability > b.onTimeProbability;
      } else if (k === "cost") {
        if (a.processorCostNumeraire !== b.processorCostNumeraire) return a.processorCostNumeraire < b.processorCostNumeraire;
      } else if (k === "contribution") {
        if (a.contributionNumeraire !== b.contributionNumeraire) return a.contributionNumeraire > b.contributionNumeraire;
      } else {
        if (a.p95DurationSec !== b.p95DurationSec) return a.p95DurationSec < b.p95DurationSec;
      }
    }
    return false;
  }

  // src/types.ts
  var PAYMENTS_V1 = "payments.v1";

  // src/router.ts
  function sameEcon(a, b) {
    return a.pathIds.join(">") === b.pathIds.join(">");
  }
  function dominatesPath(a, b) {
    const ge = a.onTimeProbability >= b.onTimeProbability && a.processorCostNumeraire <= b.processorCostNumeraire && a.p95DurationSec <= b.p95DurationSec && a.contributionNumeraire >= b.contributionNumeraire;
    const strict = a.onTimeProbability > b.onTimeProbability || a.processorCostNumeraire < b.processorCostNumeraire || a.p95DurationSec < b.p95DurationSec || a.contributionNumeraire > b.contributionNumeraire;
    return ge && strict;
  }
  function decide(req, graph, policy, opts = {}) {
    const cfg = graph.config;
    const notes = [];
    const promiseProblem = checkPromise(req, cfg);
    if (promiseProblem) return noRoute(graph, promiseProblem);
    const source = graph.byId.get(req.sourceAccountId);
    if (!source) return noRoute(graph, "source account not found");
    if (source.asset !== req.promise.exactDebit.assetId) return noRoute(graph, "debit asset does not match the source");
    if (!isEligible(source, req.owner)) return noRoute(graph, "source account not eligible for owner");
    const dest = graph.byId.get(req.destinationId);
    if (!dest) return noRoute(graph, "destination not found");
    if (dest.asset !== req.promise.promisedCredit.assetId) return noRoute(graph, "credit asset does not match the destination");
    if (!isEligible(dest, req.owner)) return noRoute(graph, "destination not eligible for owner");
    let paths;
    let providerCalls = 0;
    const algorithm = policy.algorithm === "exact" || req.promise.kind === "fixed_payout" ? "exact" : "label_setting";
    if (policy.algorithm === "cached_repricing") notes.push("No cache supplied. Used " + algorithm);
    if (algorithm === "exact") {
      const r = enumeratePaths(graph, req.sourceAccountId, req.destinationId, policy.maxHops, { owner: req.owner });
      paths = r.paths;
      providerCalls = r.expansions;
      if (r.truncated) notes.push("exact enumeration truncated");
    } else {
      const startAmount = req.promise.exactDebit;
      const r = labelSetting(graph, req.sourceAccountId, req.destinationId, startAmount, policy.maxHops, {
        owner: req.owner,
        maxExpansions: policy.maxLabelExpansions,
        deadlineSec: (new Date(req.deadline).getTime() - new Date(req.asOf).getTime()) / 1e3,
        asOfMs: new Date(req.asOf).getTime(),
        hardDeadline: policy.hardDeadline,
        allowIndicative: policy.allowIndicative
      });
      paths = r.paths;
      providerCalls = r.expansions;
      if (r.truncated) notes.push("label setting truncated");
    }
    const evals = [];
    const seen = /* @__PURE__ */ new Set();
    for (const p of paths) {
      const key = p.map((l) => l.id).join(">");
      if (seen.has(key)) continue;
      seen.add(key);
      if (!policy.allowIndicative && p.some((l) => l.quoteType === "indicative")) continue;
      evals.push(evaluatePath(cfg, p, req, policy));
    }
    const feasible = evals.filter((e) => e.feasible && (!policy.declineIfEvidenceWeak || e.onTimeProbability >= policy.minOnTimeProbability));
    if (feasible.length === 0) {
      const anyFeasible = evals.filter((e) => e.feasible);
      const reason = anyFeasible.length > 0 ? `no route meets the on-time probability floor ${policy.minOnTimeProbability}` : evals.length === 0 ? "no path reaches the destination under owner/eligibility rules" : "no feasible route meets the promise, deadline and policy bounds";
      const d = noRoute(graph, reason);
      d.notes = notes;
      d.dominated = evals;
      d.providerCalls = providerCalls;
      d.algorithm = algorithm;
      return d;
    }
    const frontier = feasible.filter((e) => !feasible.some((o) => !sameEcon(o, e) && dominatesPath(o, e)));
    const fastest = feasible.reduce((a, b) => b.p95DurationSec < a.p95DurationSec ? b : a);
    const cheapest = feasible.reduce((a, b) => b.processorCostNumeraire < a.processorCostNumeraire ? b : a);
    const bestContribution = feasible.reduce((a, b) => b.contributionNumeraire > a.contributionNumeraire ? b : a);
    let chosen = feasible[0];
    for (const e of feasible) {
      if (betterThan(e, chosen, policy.objectiveOrder)) chosen = e;
      else if (!betterThan(chosen, e, policy.objectiveOrder)) {
        if (e.contributionNumeraire > chosen.contributionNumeraire) chosen = e;
        else if (e.contributionNumeraire === chosen.contributionNumeraire && e.pathIds.join(">") < chosen.pathIds.join(">")) chosen = e;
      }
    }
    if (chosen.fxSpreadBps > policy.fxSpreadCapBps) notes.push(`chosen spread ${chosen.fxSpreadBps}bps above cap ${policy.fxSpreadCapBps}bps`);
    if (chosen.onTimeProbability < policy.minOnTimeProbability) notes.push(`chosen on-time prob below floor`);
    const decisiveConstraint = decisive(chosen, req, policy, frontier);
    const flips = opts.computeFlips === false ? emptyFlips("flip search skipped") : computeFlips(req, graph, policy, chosen, feasible, frontier);
    const dominated = evals.filter((e) => !frontier.some((f) => sameEcon(f, e)));
    return {
      chosen,
      feasible,
      frontier,
      fastest,
      cheapest,
      bestContribution,
      dominated,
      decisiveConstraint,
      flips,
      providerCalls,
      graphVersion: graphDigest(cfg),
      algorithm,
      notes
    };
  }
  function checkPromise(req, cfg) {
    const p = req.promise;
    if (!p || !p.promisedCredit || !p.exactDebit) return "promise requires promisedCredit and exactDebit";
    if (p.kind !== "fixed_payout" && p.kind !== "fixed_debit") return "promise kind must be fixed_payout or fixed_debit";
    const badAmount = (a) => !a || typeof a.atoms !== "string" || !/^-?\d+$/.test(a.atoms) || typeof a.scale !== "number" || !Number.isInteger(a.scale) || a.scale < 0 || a.scale > 30 || BigInt(a.atoms) <= 0n;
    if (badAmount(p.promisedCredit) || badAmount(p.exactDebit)) return "promise amounts must have integer atoms and a non-negative scale";
    if (p.minDelivery && badAmount(p.minDelivery)) return "minDelivery amount is malformed";
    if (p.maxDebit && badAmount(p.maxDebit)) return "maxDebit amount is malformed";
    if (p.maxDebit && p.maxDebit.assetId !== p.exactDebit.assetId) return "maxDebit must share the debit asset";
    for (const asset of [p.promisedCredit.assetId, p.exactDebit.assetId]) {
      if (!cfg.benchmarks[asset]) return `no benchmark for asset ${asset}`;
      if (cfg.assetScales[asset] === void 0) return `no scale for asset ${asset}`;
    }
    if (Number.isNaN(Date.parse(req.asOf)) || Number.isNaN(Date.parse(req.deadline))) return "asOf and deadline must be valid dates";
    if (p.kind === "fixed_debit" && !p.minDelivery) return "fixed_debit promise requires a minDelivery";
    return null;
  }
  function emptyFlips(explanation) {
    return { priceBpsToFlip: null, deadlineSecToFlip: null, liquidityNumeraireToFlip: null, cutoffSecToFlip: null, explanation };
  }
  function noRoute(graph, reason) {
    return {
      chosen: null,
      feasible: [],
      frontier: [],
      fastest: null,
      cheapest: null,
      bestContribution: null,
      dominated: [],
      decisiveConstraint: reason,
      flips: { priceBpsToFlip: null, deadlineSecToFlip: null, liquidityNumeraireToFlip: null, cutoffSecToFlip: null, explanation: reason },
      providerCalls: 0,
      graphVersion: graphDigest(graph.config),
      algorithm: "none",
      notes: [],
      noSafeRouteReason: reason
    };
  }
  function decisive(chosen, req, policy, frontier) {
    const remaining = (new Date(req.deadline).getTime() - new Date(req.asOf).getTime()) / 1e3;
    const deadlineSlack = remaining - chosen.p95DurationSec;
    const probSlack = chosen.onTimeProbability - policy.minOnTimeProbability;
    const spreadSlack = policy.fxSpreadCapBps - chosen.fxSpreadBps;
    const parts = [
      { name: "deadline", slack: deadlineSlack, frac: remaining > 0 ? deadlineSlack / remaining : -1 },
      { name: "on-time probability floor", slack: probSlack, frac: policy.minOnTimeProbability > 0 ? probSlack / policy.minOnTimeProbability : 1 },
      { name: "FX spread cap", slack: spreadSlack, frac: policy.fxSpreadCapBps > 0 ? spreadSlack / policy.fxSpreadCapBps : 1 }
    ];
    parts.sort((a, b) => a.frac - b.frac);
    const binding = parts[0];
    const rival = frontier.filter((f) => f.pathIds.join(">") !== chosen.pathIds.join(">"));
    if (binding.slack < 0) return `${binding.name} is violated by the chosen route`;
    const gapToRival = rival.length ? rival.map((r) => r.processorCostNumeraire > chosen.processorCostNumeraire ? r.processorCostNumeraire - chosen.processorCostNumeraire : chosen.processorCostNumeraire - r.processorCostNumeraire).reduce((a, b) => b < a ? b : a) : 0n;
    if (binding.name === "deadline") return `deadline binds: ${chosen.p95DurationSec}s p95 against ${remaining}s left, nearest rival differs by ${gapToRival} numeraire minor units`;
    if (binding.name === "on-time probability floor") return `on-time probability floor binds: ${(chosen.onTimeProbability * 100).toFixed(2)}% against floor ${(policy.minOnTimeProbability * 100).toFixed(2)}%`;
    return `FX spread cap binds: route spread ${chosen.fxSpreadBps}bps against cap ${policy.fxSpreadCapBps}bps`;
  }
  function cloneGraphWith(graph, mutate2) {
    const cfg = JSON.parse(JSON.stringify(graph.config));
    mutate2(cfg);
    return { config: cfg, byId: new Map(cfg.nodes.map((n) => [n.id, n])), outgoing: /* @__PURE__ */ new Map(), incoming: /* @__PURE__ */ new Map() };
  }
  function rebuild(graph) {
    const outgoing = /* @__PURE__ */ new Map();
    const incoming = /* @__PURE__ */ new Map();
    for (const l of graph.config.legs) {
      (outgoing.get(l.from) ?? outgoing.set(l.from, []).get(l.from)).push(l);
      (incoming.get(l.to) ?? incoming.set(l.to, []).get(l.to)).push(l);
    }
    return { config: graph.config, byId: new Map(graph.config.nodes.map((n) => [n.id, n])), outgoing, incoming };
  }
  function chosenKey(d) {
    return d.chosen ? d.chosen.pathIds.join(">") : "none";
  }
  function computeFlips(req, graph, policy, chosen, feasible, frontier) {
    const explanationParts = [];
    let priceBpsToFlip = null;
    {
      const chosenKeyStr = chosen.pathIds.join(">");
      for (let bps = 0; bps <= 500; bps += 1) {
        const g = cloneGraphWith(graph, (cfg) => {
          for (const l of cfg.legs) {
            if (chosen.pathIds.includes(l.id) && l.rate) {
              l.rate = { num: String(BigInt(l.rate.num) * BigInt(1e4 - bps)), den: String(BigInt(l.rate.den) * 10000n) };
            }
          }
        });
        const d = decide(req, rebuild(g), policy, { computeFlips: false });
        if (chosenKey(d) !== chosenKeyStr) {
          priceBpsToFlip = bps;
          explanationParts.push(`worsening the chosen route rate by ${bps} bps flips the choice`);
          break;
        }
      }
    }
    let deadlineSecToFlip = null;
    {
      const baseKey = chosen.pathIds.join(">");
      for (let extra = 0; extra <= 86400; extra += Math.max(30, Math.floor(86400 / 200))) {
        const r2 = { ...req, deadline: new Date(new Date(req.deadline).getTime() + extra * 1e3).toISOString() };
        const d = decide(r2, graph, policy, { computeFlips: false });
        if (chosenKey(d) !== baseKey) {
          deadlineSecToFlip = extra;
          explanationParts.push(`extending the deadline by ${extra}s flips the choice`);
          break;
        }
      }
    }
    let liquidityToFlip = null;
    {
      const totalCap = chosen.legs.reduce((acc, l) => acc + BigInt(l.capacityNumeraire), 0n);
      const baseKey = chosen.pathIds.join(">");
      for (let pct = 0; pct <= 100; pct += 1) {
        const factor = BigInt(100 - pct);
        const g = cloneGraphWith(graph, (cfg) => {
          for (const l of cfg.legs) {
            if (chosen.pathIds.includes(l.id)) l.capacityNumeraire = (BigInt(l.capacityNumeraire) * factor / 100n).toString();
          }
        });
        const d = decide(req, rebuild(g), policy, { computeFlips: false });
        if (chosenKey(d) !== baseKey) {
          liquidityToFlip = `-${pct}% of ${totalCap.toString()} numeraire minor units across the chosen legs`;
          explanationParts.push(`removing ${pct}% of chosen-leg capacity flips the choice`);
          break;
        }
      }
    }
    let cutoffSecToFlip = null;
    {
      const baseKey = chosen.pathIds.join(">");
      for (let shiftMin = 0; shiftMin <= 1440; shiftMin += 5) {
        const g = cloneGraphWith(graph, (cfg) => {
          for (const l of cfg.legs) {
            if (!chosen.pathIds.includes(l.id)) continue;
            const cal = cfg.calendars[l.calendar];
            if (!cal) continue;
            const [h, m] = cal.cutoffs.length ? cal.cutoffs[cal.cutoffs.length - 1].split(":").map(Number) : [23, 59];
            const total = Math.max(0, h * 60 + m - shiftMin);
            cal.cutoffs = [String(Math.floor(total / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0")];
          }
        });
        const d = decide(req, rebuild(g), policy, { computeFlips: false });
        if (chosenKey(d) !== baseKey) {
          cutoffSecToFlip = shiftMin * 60;
          explanationParts.push(`moving the chosen-leg cutoff earlier by ${shiftMin} min flips the choice`);
          break;
        }
      }
    }
    return {
      priceBpsToFlip,
      deadlineSecToFlip,
      liquidityNumeraireToFlip: liquidityToFlip,
      cutoffSecToFlip,
      explanation: explanationParts.join("; ") || "no single small change flips the choice within the searched range"
    };
  }
  function buildPlan(req, graph, policy, decision, planId, events = []) {
    const chosen = decision.chosen;
    if (!chosen) throw new Error("cannot build a plan with no chosen route");
    const cfg = graph.config;
    const num = cfg.numeraireAsset;
    const numScale = cfg.numeraireScale;
    const benchOf = (asset) => {
      const b = cfg.benchmarks[asset];
      return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den));
    };
    const totalExpected = chosen.schedule.reduce((a, s) => a + s.expectedSec, 0) || 1;
    const shareOf = (total) => {
      const shares = chosen.schedule.map((s) => total * BigInt(s.expectedSec) / BigInt(totalExpected));
      const allocated = shares.reduce((a, b) => a + b, 0n);
      if (shares.length > 0) shares[shares.length - 1] = shares[shares.length - 1] + (total - allocated);
      return shares;
    };
    const fundingShares = shareOf(chosen.fundingNumeraire);
    const lossShares = shareOf(chosen.expectedLossNumeraire);
    const legs = chosen.schedule.map((s, i) => {
      const leg = chosen.legs.find((l) => l.id === s.legId);
      const fromNode = cfg.nodes.find((n) => n.id === leg.from);
      const toNode = cfg.nodes.find((n) => n.id === leg.to);
      const feeNumeraire = valueInNumeraire(s.fee, benchOf(s.debit.assetId), numScale);
      const fundingShare = fundingShares[i];
      const lossShare = lossShares[i];
      const gas = leg.network ? 5n : 0n;
      return {
        legId: leg.id,
        fromLocation: fromNode.location,
        toLocation: toNode.location,
        rail: leg.rail,
        provider: leg.provider,
        network: leg.network,
        fromAsset: s.debit.assetId,
        toAsset: s.credit.assetId,
        debit: s.debit,
        debitNumeraire: valueInNumeraire(s.debit, benchOf(s.debit.assetId), numScale).toString(),
        credit: s.credit,
        quote: {
          quoteId: `${leg.id}-q-${req.asOf}`,
          firm: leg.quoteType === "firm",
          expiry: new Date(new Date(req.asOf).getTime() + leg.quoteTtlSec * 1e3).toISOString(),
          rate: { num: leg.rate.num, den: leg.rate.den },
          fromAsset: s.debit.assetId,
          toAsset: s.credit.assetId
        },
        fees: {
          provider: makeAmount(num, feeNumeraire, numScale),
          fx: makeAmount(num, s.fxSpreadCostNumeraire, numScale),
          network: makeAmount(num, gas, numScale),
          funding: makeAmount(num, fundingShare, numScale),
          other: makeAmount(num, lossShare, numScale)
        },
        expectedDurationSec: s.expectedSec,
        finality: leg.finality,
        dependencies: leg.deps
      };
    });
    const alternatives = [];
    const pushAlt = (e, role) => {
      if (!e) return;
      alternatives.push({
        planId: `${planId}:${e.pathIds.join(">")}`,
        role,
        reason: role === "chosen" ? decision.decisiveConstraint : role,
        expectedFeeNumeraire: e.processorCostNumeraire.toString(),
        onTimeProbability: e.onTimeProbability,
        p95DurationSec: e.p95DurationSec,
        feasible: e.feasible,
        costDeltaVsChosen: (e.processorCostNumeraire - chosen.processorCostNumeraire).toString(),
        timeDeltaSecVsChosen: e.p95DurationSec - chosen.p95DurationSec,
        onTimeDeltaVsChosen: +(e.onTimeProbability - chosen.onTimeProbability).toFixed(6)
      });
    };
    pushAlt(decision.chosen, "chosen");
    pushAlt(decision.fastest, "fastest");
    pushAlt(decision.cheapest, "cheapest");
    pushAlt(decision.bestContribution, "best_contribution");
    for (const f of decision.frontier) if (f.pathIds.join(">") !== chosen.pathIds.join(">")) pushAlt(f, "dominated");
    return {
      version: PAYMENTS_V1,
      tenantId: req.tenantId,
      entityId: req.entityId,
      transferId: req.transferId,
      planId,
      policyVersion: policy.version,
      asOf: req.asOf,
      deadline: req.deadline,
      sourceAccountId: req.sourceAccountId,
      destinationId: req.destinationId,
      promise: req.promise,
      legs,
      benchmarks: Object.fromEntries(
        Object.entries(cfg.benchmarks).map(([a, b]) => [a, { rateToNumeraire: b.rateToNumeraire, asOf: req.asOf }])
      ),
      objective: {
        feasible: true,
        onTimeProbability: chosen.onTimeProbability,
        expectedFeeNumeraire: chosen.processorCostNumeraire.toString(),
        fxSpreadNumeraire: chosen.fxSpreadNumeraire.toString(),
        p95DurationSec: chosen.p95DurationSec,
        expectedContributionNumeraire: chosen.contributionNumeraire.toString(),
        customerPriceNumeraire: chosen.customerDebitValueNumeraire.toString(),
        recipientProceedsNumeraire: valueInNumeraire(chosen.credit, (() => {
          const b = cfg.benchmarks[chosen.credit.assetId];
          return rate(BigInt(b.rateToNumeraire.num), BigInt(b.rateToNumeraire.den));
        })(), numScale).toString(),
        processorCostNumeraire: chosen.processorCostNumeraire.toString(),
        allInCostNumeraire: chosen.allInCostNumeraire.toString(),
        capitalReturnPerDay: (() => {
          if (chosen.customerDebitValueNumeraire === 0n) return void 0;
          const days = chosen.expectedDurationSec > 0 ? chosen.expectedDurationSec / 86400 : 1 / 24;
          const daily = chosen.contributionNumeraire * 10n ** 6n / chosen.customerDebitValueNumeraire;
          return (Number(daily) / 1e6 / (days || 1 / 24)).toFixed(6);
        })()
      },
      bindingRule: decision.decisiveConstraint,
      alternatives,
      evidence: {
        graphVersion: decision.graphVersion,
        providerCalls: decision.providerCalls,
        notes: [...decision.notes, ...events.map((e) => `event ${e.eventId} ${e.status}`)]
      }
    };
  }

  // src/browser.ts
  function mutate(c) {
    const out = c.addBankD ? addSyntheticBank(defaultGraphConfig, "bankD") : structuredClone(defaultGraphConfig);
    const dropNodes = /* @__PURE__ */ new Set();
    const dropLegs = /* @__PURE__ */ new Set();
    for (const bank of c.disabledBanks) {
      const suffix = bank.replace("bank", "");
      dropNodes.add(`usd-bank${suffix}`);
      dropNodes.add(`mxn-bank${suffix}`);
      for (const l of out.legs) if (l.id.includes(`bank${suffix}`)) dropLegs.add(l.id);
    }
    out.nodes = out.nodes.filter((n) => !dropNodes.has(n.id));
    out.legs = out.legs.filter((l) => !dropLegs.has(l.id) && !dropNodes.has(l.from) && !dropNodes.has(l.to)).filter((l) => l.quoteTtlSec >= c.quoteExpirySec).map((l) => ({
      ...l,
      durationSec: Math.round(l.durationSec * c.congestion),
      jitterSec: Math.round(l.jitterSec * c.congestion),
      capacityNumeraire: String(Math.round(Number(l.capacityNumeraire) * c.capacityShock))
    }));
    return out;
  }
  function runExplainer(c) {
    const cfg = mutate(c);
    const graph = buildGraph(cfg);
    const asOf = "2026-12-21T14:00:00.000Z";
    const deadline = new Date(new Date(asOf).getTime() + c.deadlineMin * 6e4).toISOString();
    const atoms = String(Math.round(c.amountUsd * 100));
    const minCredit = String(Math.round(Number(atoms) * 18.1));
    const req = {
      tenantId: "tenant:acme",
      entityId: "entity:acme-us",
      transferId: "T1",
      planId: "P1",
      asOf,
      deadline,
      sourceAccountId: "usd-bankA",
      destinationId: "mxn-bankA",
      owner: "tenant:acme",
      promise: {
        kind: "fixed_debit",
        exactDebit: { assetId: "USD", atoms, scale: 2 },
        promisedCredit: { assetId: "MXN", atoms: minCredit, scale: 2 },
        minDelivery: { assetId: "MXN", atoms: minCredit, scale: 2 }
      }
    };
    const policy = {
      ...DEFAULT_POLICY,
      objectiveOrder: c.costFirst ? "safety_then_cost_then_ontime_then_speed" : "safety_then_ontime_then_cost_then_speed",
      minOnTimeProbability: c.minOnTime
    };
    const d = decide(req, graph, policy, { computeFlips: true });
    const plan = d.chosen ? buildPlan(req, graph, policy, d, "P1") : null;
    const row = (e) => ({
      key: e.pathIds.join(">"),
      cost: e.processorCostNumeraire.toString(),
      costUsd: (Number(e.processorCostNumeraire) / 100).toFixed(2),
      p95Sec: e.p95DurationSec,
      onTime: +(e.onTimeProbability * 100).toFixed(2),
      contribution: (Number(e.contributionNumeraire) / 100).toFixed(2),
      credit: formatAmount(e.credit),
      spreadBps: e.fxSpreadBps,
      deps: e.deps
    });
    return {
      feasible: d.feasible.map(row),
      frontier: d.frontier.map(row),
      rejected: d.dominated.map((e) => ({ key: e.pathIds.join(">"), reasons: e.infeasibleReasons, onTime: +(e.onTimeProbability * 100).toFixed(2), costUsd: (Number(e.processorCostNumeraire) / 100).toFixed(2) })),
      chosen: d.chosen ? row(d.chosen) : null,
      fastest: d.fastest ? row(d.fastest) : null,
      cheapest: d.cheapest ? row(d.cheapest) : null,
      bestContribution: d.bestContribution ? row(d.bestContribution) : null,
      decisive: d.decisiveConstraint,
      flips: d.flips,
      noSafeRoute: d.noSafeRouteReason ?? null,
      plan: plan ? JSON.parse(JSON.stringify(plan, (_k, v) => typeof v === "bigint" ? v.toString() : v)) : null
    };
  }
  globalThis.SOR = { runExplainer };
  return __toCommonJS(browser_exports);
})();
