
// PF1 v12 only applies a Change to paths it registered up front (actor.changeOverrides), and it
// builds that list without this hook, so custom paths added here would be dropped. Register them.
function registerNewPaths(count, _target, result, { actor } = {}) {
  const overrides = actor?.changeOverrides;
  if (!overrides) return;
  for (const path of result.slice(count)) {
    if (overrides[path]) continue;
    const entry = { add: Object.create(null), set: Object.create(null) };
    for (const type of Object.keys(pf1.config.bonusTypes)) {
      entry.add[type] = { value: null, sources: [] };
      entry.set[type] = { value: null, sources: [] };
    }
    overrides[path] = entry;
  }
}
registerNewPaths.before = (_target, result) => result.length;
// PF1 v12 renamed its hooks and changed some arguments (the old names are removed in PF1 v13).
// These map each old hook to its new one and pass the arguments in the old order.
const PF1_HOOKS = {
  pf1AddDefaultChanges: ["pf1.change.defaults", (actor, changes) => [actor, changes]],
  pf1ApplyDamage: ["pf1.damage.configure", (actor, options) => [actor, options]],
  pf1CreateActionUse: ["pf1.action.init", (actionUse) => [actionUse]],
  pf1GetChangeFlat: ["pf1.change.targets", (target, result, { type, value, actor } = {}) => [result, target, type, value, actor], registerNewPaths],
  pf1PrepareDerivedActorData: ["pf1.actor.prepareDerivedData", (actor) => [actor]],
};
function onPf1Hook(oldName, fn) {
  const [name, args, after] = PF1_HOOKS[oldName];
  return Hooks.on(name, (...a) => {
    const state = after?.before?.(...a);
    const result = fn(...args(...a));
    after?.(state, ...a);
    return result;
  });
}

const ID = "shou-pf1-defense-changes-rb";
const RB = "ckl-roll-bonuses";

/*
 * How it works
 * ------------
 * Bonus types (added from the Roll Bonuses picker on an item's Advanced tab) are applied passively,
 * the same way Roll Bonuses' Armor Focus is: through PF1's `pf1AddDefaultChanges` hook, as real
 * ItemChanges. So AC/CMD/saves show in the sheet tooltips with the item as their source, and typed
 * bonuses follow PF1's normal stacking.
 *
 * DR / energy resistance / immunities / vulnerabilities are pushed as `rbxr.*` changes, which this
 * module turns into real defenses itself (see "Defense plumbing" at the bottom). It does not need
 * shou-pf1-defense-changes, and uses its own target names so both can be installed side by side.
 *
 * Gating: if the item has NO Roll Bonuses conditional targets, the bonuses are always on while the
 * item is active (equipped / buff on / feat enabled). If it has conditional targets, they are checked
 * with the item's any/all toggle, like other Roll Bonuses conditional bonuses.
 *
 * Conditions are evaluated during actor data preparation. "Self" conditions (your conditions, your
 * boolean flags, your equipped gear) update whenever the actor changes. "Target" conditions use your
 * current token targets, which do not trigger a data refresh, so avoid them for passive defenses.
 */

let rb = null; // Roll Bonuses API, set when Roll Bonuses is ready

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const loc = (key) => game.i18n.localize(key);
const flag = (item, key) => item.getFlag(RB, key);

/** Conditional targets on this item, read from its boolean flags (works during data prep). */
function conditionalTargetsOn(item) {
  return (rb?.allConditionalTargetTypes ?? []).filter((t) => item.hasItemBooleanFlag?.(t.key));
}

/** No conditional targets: always on. Otherwise apply the item's any/all toggle. */
function conditionsMet(item, actor) {
  const targets = conditionalTargetsOn(item);
  if (!targets.length) return true;
  const mode = flag(item, "target-toggle") === "all" ? "every" : "some";
  return targets[mode]((target) => {
    try {
      // Evaluate this one item directly, so it works even when the item is hidden from the
      // actor's flags (Incoming items are hidden from their owner).
      return (target._filterToApplicableSources(actor, [item]) ?? []).includes(item);
    } catch (err) {
      console.error(`${ID} | condition check failed on ${item.name}`, err);
      return false;
    }
  });
}

function makeChange(item, { target, formula, type = "untyped" }) {
  return new pf1.models.components.Change(
    {
      _id: foundry.utils.randomID(16),
      formula: `${formula}`,
      type,
      operator: "add",
      priority: 0,
      target,
      flavor: item.name,
    },
    { parent: item }
  );
}

let labelHelper; // Roll Bonuses' internal header helper, loaded lazily
async function loadLabelHelper() {
  try {
    ({ showLabel: labelHelper } = await import(
      foundry.utils.getRoute(`modules/${RB}/src/handlebars-handlers/bonus-inputs/show-label.mjs`)
    ));
  } catch (err) {
    labelHelper = null;
    console.warn(`${ID} | Roll Bonuses header helper not found; inputs will show without a header`, err);
  }
}

function header(bonus, item, html) {
  labelHelper?.(
    { item, journal: bonus.journal, label: bonus.label, tooltip: bonus.tooltip, parent: html },
    { inputType: "bonus" }
  );
}

// ---------------------------------------------------------------------------------------------
// Bonus type definitions
// ---------------------------------------------------------------------------------------------

const DEFENSE_TARGETS = [
  "ac", "aac", "sac", "nac", "tac", "ffac", "cmd", "ffcmd",
  "allSavingThrows", "fort", "ref", "will", "spellResist",
];

function defenseTargetChoices() {
  const out = {};
  for (const id of DEFENSE_TARGETS) {
    const label = pf1.config.buffTargets[id]?.label;
    if (label) out[id] = loc(label);
  }
  return out;
}

// ---- Live option lists (read from PF1's registries every time, so custom types are included) ----

function damageTypeLabel(t) {
  return loc(t.name ?? t.id);
}

/** All real damage types, including custom ones registered by the world or other modules. */
function damageTypeChoices({ category, notCategory } = {}) {
  const out = {};
  for (const t of pf1.registry.damageTypes ?? []) {
    if (t.isModifier || t.id === "untyped") continue;
    if (category && t.category !== category) continue;
    if (notCategory && t.category === notCategory) continue;
    out[t.id] = damageTypeLabel(t);
  }
  return out;
}

// ---- Type names ----
// Energy resistance, immunity and the percentage bonus take any damage type name, not just PF1's registered types. Names from the
// custom box have no id, so they are compared by name: trimmed, ignoring capitals, whole name only.

/** One spelling per type: the registry id if PF1 knows the id or name, otherwise the lowercased name. */
function typeKey(type) {
  const name = `${type?.id ?? type ?? ""}`.trim();
  if (!name || pf1.registry.damageTypes.get(name)) return name;
  const lower = name.toLowerCase();
  for (const t of pf1.registry.damageTypes) {
    if (t.id.toLowerCase() === lower || damageTypeLabel(t).trim().toLowerCase() === lower) return t.id;
  }
  return lower;
}
const typeKeys = (types) => new Set([...(types ?? [])].map(typeKey).filter(Boolean));

/** Not a PF1 damage type: matches hit point healing, whatever its source. */
const healingKey = () => typeKey("healing");

function typeLabel(key) {
  const t = pf1.registry.damageTypes.get(key);
  return t ? damageTypeLabel(t) : key.replace(/^./, (c) => c.toUpperCase());
}

// Keys become part of a data path, where a "." in a name would split it.
const encodeKey = (key) => encodeURIComponent(key).replaceAll(".", "%2E");
const decodeKey = (key) => decodeURIComponent(key);

/** The actor's always-on percentages: { typeKey: percent }. */
function passivePercents(actor) {
  const out = {};
  for (const [key, pct] of Object.entries(actor?.system?.[SCRATCH]?.dv ?? {})) if (pct) out[decodeKey(key)] = pct;
  return out;
}

/** Custom damage names already used by items in this world (attacks and Roll Bonuses damage), for the picker. */
let customNames = null;
function knownCustomTypes(actor) {
  if (!customNames || Date.now() - customNames.time > 30000) customNames = { time: Date.now(), names: new Map() };
  const names = customNames.names;
  const add = (types) => {
    for (const type of types ?? []) {
      if (typeof type !== "string" || !type.trim()) continue;
      const key = typeKey(type);
      if (!pf1.registry.damageTypes.get(key) && !names.has(key)) names.set(key, type.trim());
    }
  };
  const scan = (item) => {
    const src = item._source;
    for (const action of Object.values(src.system?.actions ?? {})) {
      for (const list of ["parts", "critParts", "nonCritParts"]) {
        for (const part of Object.values(action?.damage?.[list] ?? {})) add(part?.types);
      }
    }
    const extra = src.flags?.[RB]?.bonus_damage;
    if (Array.isArray(extra)) for (const part of extra) add(part?.types);
  };
  if (!names.scanned) {
    names.scanned = true;
    for (const item of game.items ?? []) scan(item);
    for (const a of game.actors ?? []) for (const item of a.items) scan(item);
  }
  for (const item of actor?.items ?? []) scan(item); // unlinked tokens
  return names;
}

/** Healing (if asked for), PF1's types, and custom names in use or already chosen on this item. */
function typeChoices(item, chosen = [], { healing = true, ...filter } = {}) {
  const out = { ...(healing ? { [healingKey()]: "Healing" } : {}), ...damageTypeChoices(filter) };
  const custom = item ? [...knownCustomTypes(item.actor)] : [];
  custom.sort((a, b) => a[1].localeCompare(b[1]));
  for (const [key, name] of custom) out[key] ??= name;
  // Chosen names are stored as typed, so list them the same way, once.
  for (const type of chosen) {
    const key = typeKey(type);
    if (type === key) continue;
    out[type] = out[key] ?? type;
    delete out[key];
  }
  return out;
}

function drChoices() {
  const out = { none: "\u2013 (DR/-)" };
  Object.assign(out, damageTypeChoices({ category: "physical" }));
  for (const [id, key] of Object.entries(pf1.config.damageResistances ?? {})) out[id] = loc(key);
  for (const m of pf1.registry.materials ?? []) {
    if ((m.dr && !m.treatedAs) || m.id === "magic") out[m.id] = loc(m.shortName || m.name);
  }
  return out;
}

function conditionChoices() {
  const out = {};
  const registry = pf1.registry.conditions;
  if (registry?.size || registry?.contents?.length) {
    for (const c of registry) out[c.id] = loc(c.name ?? c.id);
  } else {
    for (const [id, key] of Object.entries(pf1.config.conditionTypes ?? {})) out[id] = loc(key);
  }
  return out;
}

// ---- Settings ----

const SETTING_STACK = "stackResistances";
/** Do separate DR ("dr") or energy resistances ("eres") of the same type add up? Shou PF1 Defense Changes decides if it is on. */
const stackResistances = (kind) => {
  const api = game.modules.get("shou-pf1-defense-changes")?.api;
  const shared = kind === "dr" ? api?.stacksDR : api?.stacksER;
  if (shared) return shared();
  try {
    return !!game.settings.get(ID, SETTING_STACK);
  } catch {
    return false;
  }
};

const SETTING_VULN = "applyVulnerabilities";
const SETTING_FOOTNOTE = "footnoteVulnerabilities";
const SETTING_QUICK = "quickApplyDefenses";
const quickApplyDefenses = () => {
  try {
    return !!game.settings.get(ID, SETTING_QUICK);
  } catch {
    return false;
  }
};
const footnoteVulnerabilities = () => {
  try {
    return !!game.settings.get(ID, SETTING_FOOTNOTE);
  } catch {
    return false;
  }
};
const applyVulnerabilities = () => {
  try {
    return !!game.settings.get(ID, SETTING_VULN);
  } catch {
    return false;
  }
};

Hooks.once("init", () => {
  game.settings.register(ID, SETTING_VULN, {
    name: "Apply damage vulnerabilities",
    hint: "PF1 itself applies +50% for an actor's own vulnerabilities. When on, the percent set on Vulnerability / Resistance bonuses is applied too (negative = resistance), after immunity, DR and resistance.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });

  game.settings.register(ID, SETTING_QUICK, {
    name: "Apply defenses on plain-click damage",
    hint: "A plain click on a damage button normally applies raw damage. When on, it runs PF1's full apply-damage calculation (immunity, DR, energy resistance, hardness, vulnerabilities) as shift-click would, without the dialog. Skipped automatically when PF1 Automate Damage is handling the click, so nothing is applied twice.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });

  game.settings.register(ID, SETTING_FOOTNOTE, {
    name: "Show vulnerabilities in attack footnotes",
    hint: "Adds a footnote to attack cards listing each target's vulnerability / resistance percentages that this attack's damage types hit. Visible to everyone who can see the card.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
  });

  game.settings.register(ID, SETTING_STACK, {
    name: "Stack DR and energy resistance",
    hint: "When on, DR and energy resistance from different sources add together. When off, only the highest value of each type applies (the core rule). While Shou PF1 Defense Changes is on, its own stacking settings are used instead of this one.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => {
      for (const actor of game.actors ?? []) actor.reset?.();
      for (const token of canvas?.tokens?.placeables ?? []) if (!token.document.actorLink) token.actor?.reset?.();
      for (const app of [...foundry.applications.instances.values(), ...Object.values(ui.windows)]) {
        if (app.actor || app.document?.actor) app.render?.();
      }
    },
  });
});

const BONUSES = [
  {
    sourceKey: "defense-bonus",
    kind: "bonus",
    label: "Defense Bonus",
    tooltip: "Typed bonus to AC, CMD, saves or spell resistance.",
    inputs: "formula+type+targets",
    choices: defenseTargetChoices,
    changes(item, key) {
      const formula = flag(item, `${key}-formula`);
      if (!formula) return [];
      const type = flag(item, `${key}-type`) || "untyped";
      return (flag(item, `${key}-chosen`) ?? []).map((target) => makeChange(item, { target, formula, type }));
    },
  },
  {
    sourceKey: "defense-dr",
    kind: "dr",
    label: "Damage Reduction",
    tooltip: "One DR entry, bypassed by the chosen types: with Or, any one of them bypasses it; with And, the attack needs all of them. Overlapping identical DR keeps the highest unless stacking is enabled in settings.",
    inputs: "formula+targets",
    choices: drChoices,
    changes: (item, key) => {
      const formula = flag(item, `${key}-formula`);
      const k = drKey(flag(item, `${key}-chosen`) ?? [], flag(item, `${key}-operator`));
      if (!formula || !k) return [];
      return [makeChange(item, { target: `${PREFIX}dr.${k}`, formula, type: resistType("dr") })];
    },
  },
  {
    sourceKey: "defense-eres",
    kind: "eres",
    label: "Energy Resistance",
    tooltip: "Resistance to the chosen damage types. Type any custom damage name to resist damage with that exact name. Overlapping resistance keeps the highest unless stacking is enabled in settings.",
    inputs: "formula+targets",
    choices: (item, chosen) => typeChoices(item, chosen, { healing: false, notCategory: "physical" }),
    hasCustom: true,
    changes: (item, key) => xrChanges(item, key, "eres", resistType("eres")),
  },
  {
    sourceKey: "defense-immunity",
    kind: "di",
    label: "Damage Immunity",
    tooltip: "Immunity to the chosen damage types. Type any custom damage name to be immune to damage with that exact name. Damage of several types is only stopped if all of them are covered.",
    inputs: "targets",
    choices: typeChoices,
    hasCustom: true,
    changes: (item, key) => xrChanges(item, key, "di", "untyped", "1"),
  },
  {
    sourceKey: "defense-vulnerability",
    kind: "dv",
    label: "Damage Vulnerability / Resistance (%)",
    tooltip: "Changes damage taken from the chosen types by a percentage, after immunity, DR and resistance. Positive = vulnerability (blank = 50), negative = resistance (e.g. -50 halves, -90 for 90% resist). Percentages for the same type add together; -100 or lower means no damage. Pick Healing to change hit points healed, or type any custom damage name; only damage with that exact name counts.",
    inputs: "formula+targets",
    amountLabel: "Percent (blank = 50)",
    choices: typeChoices,
    hasCustom: true,
    changes: (item, key) => xrChanges(item, key, "dv", "untyped", flag(item, `${key}-formula`) || "50"),
  },

  {
    sourceKey: "defense-condition-immunity",
    kind: "ci",
    label: "Condition Immunity",
    tooltip: "Immunity to the chosen conditions.",
    inputs: "targets",
    choices: conditionChoices,
    changes: (item, key) => xrChanges(item, key, "ci", "untyped", "1"),
  },
];

/** Enhancement-typed changes don't stack in PF1 (highest wins); untyped ones add together. */
function resistType(kind) {
  return stackResistances(kind) ? "untyped" : "enh";
}

// Combined DR is stored under one key: "<or|and>~typeA~typeB..." (single types stay plain ids).
function drKey(chosen, operator) {
  let ids = [...new Set(chosen ?? [])].filter(Boolean);
  if (ids.length > 1) ids = ids.filter((id) => id !== "none"); // DR/- combined with types is meaningless
  if (!ids.length) return null;
  if (ids.length === 1) return ids[0];
  ids.sort();
  return `${operator === "and" ? "and" : "or"}~${ids.join("~")}`;
}

function parseDrKey(key) {
  if (key === "none") return { types: [], operator: true };
  const m = /^(or|and)~(.+)$/.exec(key);
  if (!m) return { types: [key], operator: true };
  return { types: m[2].split("~").filter(Boolean), operator: m[1] === "or" };
}

function resistTypeName(id) {
  const t = pf1.registry.damageTypes?.get(id) ?? pf1.registry.materials?.get(id);
  if (t) return loc(t.shortName || t.name);
  const cfg = pf1.config.damageResistances?.[id];
  return cfg ? loc(cfg) : typeLabel(id);
}

function resistLabel(entry, type) {
  const names = entry.types.map(resistTypeName);
  const joined = names.length ? names.join(entry.operator ? " or " : " and ") : "\u2013";
  return type === "dr" ? `${entry.amount}/${joined}` : `${joined} ${entry.amount}`;
}

function xrChanges(item, key, kind, type, fixed) {
  const formula = fixed ?? flag(item, `${key}-formula`);
  if (!formula) return [];
  const chosen = flag(item, `${key}-chosen`) ?? [];
  const ids = kind === "ci" ? chosen : [...typeKeys(chosen)].map(encodeKey);
  return ids.map((id) => makeChange(item, { target: `${PREFIX}${kind}.${id}`, formula, type }));
}

function createBonusClass(def) {
  return class extends rb.sources.BaseBonus {
    static get sourceKey() { return def.sourceKey; }
    static get label() { return def.label; }
    static get tooltip() { return def.tooltip; }
    static get journal() { return ""; }
    static get isConditionalBonus() { return false; }
    static get chosenKey() { return `${this.key}-chosen`; }
    static get formulaKey() { return `${this.key}-formula`; }
    static get typeKey() { return `${this.key}-type`; }

    static getHints(source) {
      const choices = def.choices();
      const chosen = (flag(source, this.chosenKey) ?? []).map((id) => choices[id] ?? (def.hasCustom ? typeLabel(typeKey(id)) : id));
      if (!chosen.length) return [this.label];
      const parts = [this.label];
      if (def.inputs.includes("formula")) parts.push(`${flag(source, this.formulaKey) ?? ""}`);
      if (def.inputs.includes("type")) {
        const type = flag(source, this.typeKey);
        if (type) parts.push(pf1.config.bonusTypes[type] ?? type);
      }
      const joiner = def.kind === "dr" ? (flag(source, `${this.key}-operator`) === "and" ? " and " : " or ") : ", ";
      return [parts.filter(Boolean).join(" "), chosen.join(joiner)];
    }

    static async configure(item, { formula, type, chosen } = {}) {
      await item.update({
        system: { flags: { boolean: { [this.key]: true } } },
        flags: {
          [RB]: {
            [this.chosenKey]: chosen ?? [],
            ...(formula !== undefined ? { [this.formulaKey]: formula } : {}),
            ...(type !== undefined ? { [this.typeKey]: type } : {}),
          },
        },
      });
    }

    static showInputOnItemSheet({ html, isEditable, item }) {
      header(this, item, html);
      const opts = { canEdit: isEditable, inputType: "bonus", isSubLabel: true };

      if (def.inputs.includes("type")) {
        rb.inputs.textInputAndKeyValueSelect(
          {
            item,
            journal: this.journal,
            label: "Formula / Type",
            parent: html,
            select: { choices: pf1.config.bonusTypes, key: this.typeKey },
            text: { key: this.formulaKey },
            tooltip: this.tooltip,
          },
          opts
        );
      } else if (def.inputs.includes("formula")) {
        rb.inputs.textInput(
          { item, journal: this.journal, key: this.formulaKey, label: def.amountLabel ?? "Amount", tooltip: this.tooltip, parent: html },
          opts
        );
      }

      rb.inputs.traitInput(
        {
          choices: def.choices(item, flag(item, this.chosenKey) ?? []),
          hasCustom: !!def.hasCustom,
          item,
          journal: this.journal,
          key: this.chosenKey,
          label: def.inputs.includes("type") ? "Applies To" : def.kind === "dr" ? "Bypassed By" : "Types",
          parent: html,
          tooltip: this.tooltip,
        },
        opts
      );

      if (def.kind === "dr" && (flag(item, this.chosenKey) ?? []).filter((id) => id !== "none").length > 1) {
        rb.inputs.radioInput(
          {
            item,
            journal: this.journal,
            key: `${this.key}-operator`,
            label: "Combine",
            parent: html,
            tooltip: "Or: any one of the types bypasses this DR (DR/cold iron or good). And: the attack needs all of them (DR/silver and evil).",
            values: [
              { id: "or", label: "Or" },
              { id: "and", label: "And" },
            ],
          },
          opts
        );
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Conditional target: Equipped Gear (self or targeted token)
// ---------------------------------------------------------------------------------------------

/** Category tags, prefixed so they never collide with base types. */
function gearCategoryChoices() {
  const out = {};
  const { equipmentTypes, weaponTypes } = pf1.config;
  out["cat:armor"] = `Any ${loc(equipmentTypes.armor._label)}`;
  for (const [id, label] of Object.entries(equipmentTypes.armor)) if (id !== "_label") out[`cat:${id}`] = loc(label);
  out["cat:shield"] = `Any ${loc(equipmentTypes.shield._label)}`;
  for (const [id, label] of Object.entries(equipmentTypes.shield)) {
    if (id !== "_label" && id !== "other") out[`cat:${id}`] = loc(label);
  }
  for (const id of ["simple", "martial", "exotic"]) {
    if (weaponTypes[id]) out[`cat:${id}`] = `${loc(weaponTypes[id]._label)} Weapon`;
  }
  return out;
}

/** Everything an actor currently has equipped, as lowercase tags. */
function gearTags(actor) {
  const tags = new Set();
  if (!actor) return tags;
  const items = [...(actor.itemTypes?.equipment ?? []), ...(actor.itemTypes?.weapon ?? [])];
  for (const item of items) {
    if (!item.isActive) continue;
    const sys = item.system;
    if (item.type === "equipment") {
      if (sys.subType === "armor" || sys.subType === "shield") tags.add(`cat:${sys.subType}`);
      if (sys.equipmentSubtype) tags.add(`cat:${sys.equipmentSubtype}`.toLowerCase());
    } else if (item.type === "weapon" && sys.subType) {
      tags.add(`cat:${sys.subType}`);
    }
    for (const base of sys.baseTypes ?? []) if (base) tags.add(`${base}`.toLowerCase());
  }
  return tags;
}

function createEquippedGearTarget() {
  const KEY_SUFFIX = { mode: "-target", anyAll: "-any-or-all" };

  return class EquippedGearTarget extends rb.sources.BaseConditionalTarget {
    static get sourceKey() { return "equipped-gear"; }
    static get label() { return "Equipped Gear"; }
    static get tooltip() {
      return "True while you, or every token you currently target, has the chosen gear equipped. Categories match armor/shield/weapon proficiency types; anything else typed in matches item base types.";
    }
    static get journal() { return ""; }
    static get modeKey() { return `${this.key}${KEY_SUFFIX.mode}`; }
    static get anyAllKey() { return `${this.key}${KEY_SUFFIX.anyAll}`; }

    static #chosen(source) {
      return (flag(source, this.key) ?? []).filter(Boolean);
    }
    static #mode(source) {
      return flag(source, this.modeKey) || "target";
    }
    static #names(source) {
      const cats = gearCategoryChoices();
      return this.#chosen(source).map((c) => cats[c] ?? c);
    }

    static fluentDescription(source) {
      const who = this.#mode(source) === "self" ? "you have" : "your target has";
      const join = flag(source, this.anyAllKey) === "all" ? " and " : " or ";
      return `While ${who} ${this.#names(source).join(join)} equipped`;
    }

    static getHints(source) {
      const names = this.#names(source);
      if (!names.length) return;
      return [`${this.#mode(source) === "self" ? "Self" : "Target"}: ${names.join(", ")}`];
    }

    static _filterToApplicableSources(actor, sources) {
      return sources.filter((source) => {
        const wanted = this.#chosen(source).map((c) => `${c}`.toLowerCase());
        if (!wanted.length) return false;
        const everyOrSome = flag(source, this.anyAllKey) === "all" ? "every" : "some";
        const matches = (a) => {
          const tags = gearTags(a);
          return wanted[everyOrSome]((w) => tags.has(w));
        };
        if (this.#mode(source) === "self") return matches(actor);
        const targets = rb.utils.currentTargetedActors?.() ?? [];
        return targets.length > 0 && targets.every(matches);
      });
    }

    static async configure(item, gear, mode = "target") {
      await item.update({
        system: { flags: { boolean: { [this.key]: true } } },
        flags: { [RB]: { [this.key]: Array.isArray(gear) ? gear : [gear], [this.modeKey]: mode } },
      });
    }

    static showInputOnItemSheet({ html, isEditable, item }) {
      // Offer categories plus the base types this actor owns; anything else can be typed as custom.
      const choices = { ...gearCategoryChoices() };
      const owned = [...(item.actor?.itemTypes?.equipment ?? []), ...(item.actor?.itemTypes?.weapon ?? [])];
      for (const i of owned) for (const b of i.system.baseTypes ?? []) if (b) choices[b] = b;
      for (const c of this.#chosen(item)) choices[c] ??= c;

      rb.inputs.traitInput(
        {
          choices,
          hasCustom: true,
          item,
          journal: this.journal,
          key: this.key,
          label: this.label,
          parent: html,
          tooltip: this.tooltip,
        },
        { canEdit: isEditable, inputType: "target" }
      );

      rb.inputs.radioInput(
        {
          item,
          journal: this.journal,
          key: this.modeKey,
          label: "Check",
          parent: html,
          tooltip: this.tooltip,
          values: [
            { id: "target", label: "Targeted token" },
            { id: "self", label: "Self" },
          ],
        },
        { canEdit: isEditable, inputType: "target", isSubLabel: true }
      );

      if (this.#chosen(item).length > 1) {
        rb.inputs.radioInput(
          {
            item,
            journal: this.journal,
            key: this.anyAllKey,
            label: "Match",
            parent: html,
            values: [
              { id: "any", label: "Any" },
              { id: "all", label: "All" },
            ],
          },
          { canEdit: isEditable, inputType: "target", isSubLabel: true }
        );
      }
    }
  };
}


// ---------------------------------------------------------------------------------------------
// Incoming (the "flip"): a Roll Bonuses TARGET. Put it on an item together with any Roll Bonuses
// bonuses; those bonuses then apply to attacks made AGAINST the item's owner, never to the owner.
//
// The item's other targets describe the incoming attack, combined with the item's any/all toggle:
//   - ordinary targets (weapon type, action type, spell school...) are checked against the
//     attacker's action: "anyone attacking me with a sword";
//   - conditional targets: "Self" = the attacker, "Target" = the attacked token(s) (you).
//   No other targets: every incoming attack.
//
// How: while someone uses an item, the targeted tokens' Incoming items are temporarily added to the
// attacker's item flags (bonus keys only), where Roll Bonuses looks for bonus sources. Every Roll
// Bonuses bonus type then works unchanged. Cost: a flag lookup per targeted token per item use.
//
// Formulas: @attacker.* and @defender.* (the item's owner) are available in Roll Bonuses formulas
// on Incoming items, and in PF1-evaluated formulas when there is exactly one target.
// ---------------------------------------------------------------------------------------------

/** attacker actor -> { items: ItemPF[], owners: Map<ItemPF, ActorPF>, savedTargets: Map } */
const activeFlips = new Map();
let IncomingTarget = null;

const incomingKey = () => IncomingTarget?.key;
const aoeKey = () => `${incomingKey()}-aoe`;
const isIncomingItem = (item) => !!incomingKey() && !!item?.hasItemBooleanFlag?.(incomingKey());

function rbKeySets() {
  const ours = new Set(registered.map((r) => r.Bonus.key));
  const bonusKeys = new Set([...(rb.allBonusTypesKeys ?? []), ...(rb.allSpecificBonusTypesKeys ?? [])]);
  const targetKeys = new Set([...(rb.allTargetTypesKeys ?? []), ...(rb.allTargetOverrideTypesKeys ?? [])]);
  return { ours, bonusKeys, targetKeys };
}

/** Keys an Incoming item is lent to the attacker under: its bonuses, plus the Incoming target. */
function lentKeys(item) {
  const { ours, bonusKeys } = rbKeySets();
  const flags = item.system.flags?.boolean ?? []; // a Set in PF1 v12
  const keys = [...flags].filter((k) => bonusKeys.has(k) && !ours.has(k));
  keys.push(incomingKey());
  return keys;
}

function injectFlags(attacker, flip) {
  const flags = ((attacker.itemFlags ??= { boolean: {}, dictionary: {} }).boolean ??= {});
  for (const item of flip.items) {
    for (const key of lentKeys(item)) {
      flags[key] ??= { sources: [] };
      if (!flags[key].sources.includes(item)) flags[key].sources.push(item);
    }
  }
}

/** On the owner, hide Incoming items from every Roll Bonuses key except Incoming and our defenses. */
function hideIncomingFromOwner(actor) {
  const flags = actor.itemFlags?.boolean;
  if (!flags || !incomingKey()) return;
  const owned = flags[incomingKey()]?.sources ?? [];
  if (!owned.length) return;
  const { ours, bonusKeys, targetKeys } = rbKeySets();
  for (const [key, entry] of Object.entries(flags)) {
    if (key === incomingKey() || ours.has(key)) continue;
    if (!bonusKeys.has(key) && !targetKeys.has(key)) continue; // leave PF1's own flags alone
    entry.sources = entry.sources.filter((src) => !owned.includes(src));
    if (!entry.sources.length) delete flags[key];
  }
}

function recacheFormulas(flip, restore) {
  const helper = rb?.utils?.FormulaCacheHelper;
  if (!helper) return;
  for (const item of flip.items) {
    try {
      item[RB] ??= {};
      const rd = item.getRollData();
      const extra = restore ? null : { attacker: flip.attackerData, defender: flip.ownerData.get(item) ?? {} };
      helper.cacheFormulas(item, extra ? { ...rd, ...extra } : rd);
    } catch (err) {
      console.error(`${ID} | could not re-resolve formulas on ${item.name}`, err);
    }
  }
}

/** Does `source` (an Incoming item) apply to `doc`, an attacker's action/use/item? */
function incomingApplies(source, attacker, doc, savedTargets) {
  const targets = (savedTargets ?? []).filter((t) => t !== IncomingTarget && t.key !== incomingKey());
  if (!targets.length) return true;
  const mode = flag(source, "target-toggle") === "all" ? "every" : "some";
  const docItem = doc instanceof pf1.documents.ItemPF ? doc : doc?.item;
  return targets[mode]((t) => {
    try {
      if (t.isConditionalTarget) return (t._filterToApplicableSources(attacker, [source], doc) ?? []).includes(source);
      if (!docItem) return false;
      return (t._getSourcesFor(docItem, [source], doc) ?? []).includes(source);
    } catch (err) {
      console.error(`${ID} | target check failed on ${source.name}`, err);
      return false;
    }
  });
}

function createIncomingTarget() {
  return class IncomingTargetType extends rb.sources.BaseTarget {
    static get sourceKey() { return "incoming"; }
    static get label() { return "Incoming (attacks against me)"; }
    static get tooltip() {
      return "This item's Roll Bonuses bonuses apply to attacks made AGAINST this token, never to its own rolls. Other targets on this item describe the incoming attack (e.g. weapon type = attacker's weapon). In conditions, Self = the attacker and Target = this token. Formulas can use @attacker.* and @defender.*.";
    }
    static get journal() { return ""; }
    static get isGenericTarget() { return true; }

    static getHints(source) {
      return [source && flag(source, `${this.key}-aoe`) ? "Attacks against this token, including AoE" : "Attacks against this token (single target)"];
    }

    static _getSourcesFor(item, sources, doc) {
      const flip = activeFlips.get(item.actor);
      if (!flip) return [];
      return sources.filter(
        (source) => flip.items.includes(source) && incomingApplies(source, item.actor, doc, flip.savedTargets.get(source))
      );
    }

    static async configure(item, { aoe = false } = {}) {
      await item.update({
        system: { flags: { boolean: { [this.key]: true } } },
        flags: { [RB]: { [`${this.key}-aoe`]: !!aoe } },
      });
    }

    static showInputOnItemSheet({ html, isEditable, item }) {
      rb.inputs.showEnabledLabel(
        { item, journal: this.journal, key: this.key, label: this.label, parent: html, tooltip: this.tooltip },
        { canEdit: isEditable, inputType: "target" }
      );
      rb.inputs.checkboxInput(
        {
          item,
          journal: this.journal,
          key: `${this.key}-aoe`,
          label: "Also affects multi-target / AoE",
          parent: html,
          tooltip:
            "Off: only applies when this token is the attacker's only target. On: also applies when several tokens are targeted. PF1 makes one roll for all targets, so the bonus then affects that whole roll, for every target.",
        },
        { canEdit: isEditable, inputType: "target", isSubLabel: true }
      );
    }
  };
}

function beginFlip(attacker) {
  if (!IncomingTarget || !attacker || activeFlips.has(attacker)) return null;
  const targets = [...(game.user?.targets ?? [])].map((t) => t.actor).filter((a) => a && a !== attacker);
  if (!targets.length) return null;
  const multi = targets.length > 1;

  const items = [];
  const owners = new Map();
  for (const defender of targets) {
    for (const item of defender.itemFlags?.boolean?.[incomingKey()]?.sources ?? []) {
      if (multi && !flag(item, aoeKey())) continue;
      if (items.includes(item)) continue;
      items.push(item);
      owners.set(item, defender);
    }
  }
  if (!items.length) return null;

  const flip = { items, owners, savedTargets: new Map(), ownerData: new Map(), multi };
  try {
    flip.attackerData = attacker.getRollData();
    for (const owner of new Set(owners.values())) {
      const data = owner.getRollData();
      for (const [item, o] of owners) if (o === owner) flip.ownerData.set(item, data);
    }
  } catch (err) {
    console.error(`${ID} | could not build attacker/defender roll data`, err);
    flip.attackerData ??= {};
  }

  // Roll Bonuses sees only the Incoming target on these items for the duration; Incoming then
  // evaluates the item's real targets itself (as filters on the attack), so the any/all toggle
  // can never leak the item onto the wrong roll.
  for (const item of items) {
    const real = item[RB]?.targets ? [...item[RB].targets] : [];
    flip.savedTargets.set(item, real);
    if (item[RB]) item[RB].targets = [IncomingTarget];
  }

  activeFlips.set(attacker, flip);
  injectFlags(attacker, flip);
  recacheFormulas(flip, false);
  return flip;
}

function endFlip(attacker, flip) {
  activeFlips.delete(attacker);
  for (const [item, real] of flip.savedTargets) if (item[RB]) item[RB].targets = real;
  recacheFormulas(flip, true);
  try {
    // Rebuild the attacker's real flags without the borrowed items. PF1 v12's _prepareItemFlags only adds.
    attacker.itemFlags.boolean = Object.create(null);
    attacker.itemFlags.dictionary = Object.create(null);
    attacker._prepareItemFlags();
  } catch (err) {
    console.error(`${ID} | could not restore item flags on ${attacker.name}`, err);
  }
}

Hooks.once("init", () => {
  if (!globalThis.libWrapper) return;

  // The whole lifetime of an item use: dialog, rolls and chat card.
  libWrapper.register(
    ID,
    "pf1.documents.ItemPF.prototype.use",
    async function (wrapped, ...args) {
      const attacker = this.actor;
      let flip = null;
      try {
        flip = beginFlip(attacker);
      } catch (err) {
        console.error(`${ID} | could not apply incoming bonuses`, err);
      }
      try {
        return await wrapped(...args);
      } finally {
        if (flip) endFlip(attacker, flip);
      }
    },
    "WRAPPER"
  );

  // Every flag rebuild: hide owners' Incoming items from them; re-lend borrowed items mid-use.
  libWrapper.register(
    ID,
    "pf1.documents.ActorPF.prototype._prepareItemFlags",
    function (wrapped, ...args) {
      const result = wrapped(...args);
      try {
        hideIncomingFromOwner(this);
        const flip = activeFlips.get(this);
        if (flip) injectFlags(this, flip);
      } catch (err) {
        console.error(`${ID} | incoming flag handling failed on ${this.name}`, err);
      }
      return result;
    },
    "WRAPPER"
  );

  // Name the borrowed items on the chat card so everyone sees why the roll changed.
  libWrapper.register(
    ID,
    "pf1.components.ActionUse.prototype.addFootnotes",
    async function (wrapped, ...args) {
      const result = await wrapped(...args);
      try {
        const vuln = vulnerabilityFootnotes(this);
        if (vuln.length) {
          this.shared.templateData.footnotes ??= [];
          this.shared.templateData.footnotes.push(...vuln);
        }
      } catch (err) {
        console.error(`${ID} | vulnerability footnotes failed`, err);
      }
      const flip = activeFlips.get(this.actor);
      if (flip?.items.length) {
        const byOwner = new Map();
        for (const [item, owner] of flip.owners) {
          if (!byOwner.has(owner)) byOwner.set(owner, []);
          byOwner.get(owner).push(item.name);
        }
        this.shared.templateData.footnotes ??= [];
        for (const [owner, names] of byOwner) {
          this.shared.templateData.footnotes.push({ text: `Incoming from ${owner.name}: ${names.join(", ")}` });
        }
      }
      return result;
    },
    "WRAPPER"
  );
});

// @attacker / @defender for formulas PF1 evaluates during the attack.
onPf1Hook("pf1CreateActionUse", (actionUse) => {
  const rd = actionUse.shared?.rollData;
  if (!rd) return;
  try {
    const flip = activeFlips.get(actionUse.actor);
    rd.attacker ??= flip?.attackerData ?? actionUse.actor?.getRollData() ?? {};
    const targets = [...(game.user?.targets ?? [])];
    if (targets.length === 1 && targets[0].actor) rd.defender ??= targets[0].actor.getRollData();
  } catch {}
});

// ---------------------------------------------------------------------------------------------
// Registration and passive application
// ---------------------------------------------------------------------------------------------

const registered = [];
let didRegister = false;

/**
 * Register our bonus types and target with Roll Bonuses. Idempotent.
 * Does not depend on shou-pf1-defense-changes having initialized yet (its API is only read lazily),
 * because Roll Bonuses fires its ready hook during its own init, which may run before ours.
 */
function registerWithRollBonuses(api) {
  if (didRegister || !api?.utils?.registerSource || !api?.sources?.BaseBonus) return;
  didRegister = true;
  rb = api;

  for (const def of BONUSES) {
    try {
      const Bonus = createBonusClass(def);
      rb.utils.registerSource(Bonus);
      Bonus.init();
      registered.push({ Bonus, def });
    } catch (err) {
      console.error(`${ID} | failed to register ${def.label}`, err);
    }
  }

  try {
    IncomingTarget = createIncomingTarget();
    rb.utils.registerSource(IncomingTarget);
    IncomingTarget.init();
  } catch (err) {
    IncomingTarget = null;
    console.error(`${ID} | failed to register Incoming target`, err);
  }

  try {
    const Gear = createEquippedGearTarget();
    rb.utils.registerSource(Gear);
    Gear.init();
  } catch (err) {
    console.error(`${ID} | failed to register Equipped Gear target`, err);
  }

  loadLabelHelper();
  console.log(
    `${ID} | registered with Roll Bonuses:`,
    registered.map((r) => r.Bonus.key),
    "+ target_incoming + target_equipped-gear"
  );
}

// Normal path: Roll Bonuses announces itself during its init.
Hooks.once(`${RB}.ready`, registerWithRollBonuses);

// Fallbacks, in case Roll Bonuses was already ready before this listener existed.
for (const hook of ["init", "setup", "ready"]) {
  Hooks.once(hook, () => {
    const mod = game.modules.get(RB);
    registerWithRollBonuses(mod?.api ?? globalThis.RollBonuses);
    if (hook === "ready" && !didRegister) {
      ui.notifications.error(`${ID}: could not find the Roll Bonuses API. Is Roll Bonuses active?`);
    }
  });
}

onPf1Hook("pf1AddDefaultChanges", (actor, tempChanges) => {
  if (!rb || !registered.length) return;
  const flags = actor.itemFlags?.boolean;
  if (!flags) return;

  for (const { Bonus, def } of registered) {
    for (const item of flags[Bonus.key]?.sources ?? []) {
      if (isIncomingItem(item)) continue; // applied per attack instead (see Incoming defenses)
      if (!conditionsMet(item, actor)) continue;
      try {
        tempChanges.push(...def.changes(item, Bonus.key));
      } catch (err) {
        console.error(`${ID} | could not build ${def.label} changes for ${item.name}`, err);
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Defense plumbing (self-contained; does not depend on shou-pf1-defense-changes)
//
//  - Changes targeting "rbxr.<kind>.<id>" are mapped by pf1.change.targets to
//    system.<SCRATCH>.<kind>.<id>, so PF1's own change code totals them (formulas, bonus types,
//    stacking). That scratch data is rebuilt on every data prep.
//  - di / dv / ci: added to the prepared trait Sets after changes run. Prepared data is never saved.
//  - dr / eres: the DR/ER editor reads prepared data and would save derived entries, so they are
//    added only where PF1 reads them: ActorPF#getDefenses and the sheet's resistance labels.
// ---------------------------------------------------------------------------------------------

const PREFIX = "rbxr.";
const SCRATCH = "pf1rbxr";

onPf1Hook("pf1GetChangeFlat", (result, target) => {
  if (typeof target === "string" && target.startsWith(PREFIX)) {
    result.push(`system.${SCRATCH}.${target.slice(PREFIX.length)}`);
  }
});

/**
 * Tag the prepared DR / ER lists so the sheet's label formatter can find their actor. PF1 v12 rebuilds
 * these lists after pf1.actor.prepareDerivedData (in _finalizeResistances), so tag once preparation ends.
 */
function tagResistanceLists(actor) {
  for (const kind of ["dr", "eres"]) {
    const list = actor?.system?.traits?.[kind];
    if (!Array.isArray(list)) continue;
    Object.defineProperty(list, TRAIT_ACTOR, { value: actor, configurable: true });
    Object.defineProperty(list, TRAIT_KIND, { value: kind, configurable: true });
  }
}
Hooks.once("init", () => {
  if (!globalThis.libWrapper) return;
  libWrapper.register(
    ID,
    "pf1.documents.ActorPF.prototype.prepareDerivedData",
    function (wrapped, ...args) {
      const result = wrapped(...args);
      try {
        tagResistanceLists(this);
      } catch (err) {
        console.error(`${ID} | could not tag resistances`, err);
      }
      return result;
    },
    "WRAPPER"
  );
});

onPf1Hook("pf1PrepareDerivedActorData", (actor) => {
  const scratch = actor.system?.[SCRATCH];
  if (!scratch) return;
  for (const kind of ["di", "ci"]) {
    const trait = actor.system.traits?.[kind];
    if (!trait?.standard) continue;
    for (const [key, amount] of Object.entries(scratch[kind] ?? {})) {
      if (!(amount > 0)) continue;
      const id = kind === "di" ? decodeKey(key) : key;
      if (kind === "ci" || pf1.registry.damageTypes.get(id)) trait.standard.add(id);
      else trait.custom?.add(typeLabel(id)); // applied by name, see customImmunities
    }
  }
  // Percent vulnerabilities / resistances are listed as labels ("Slashing +1000%") in the custom
  // list, NOT as standard ids: other damage modules (e.g. Automate Damage) treat standard ids as a
  // flat x1.5. The percentages themselves are applied by this module when damage is applied.
  const dv = actor.system.traits?.dv;
  if (dv?.custom) {
    for (const [id, pct] of Object.entries(passivePercents(actor))) dv.custom.add(percentLabel(id, pct));
  }
});

function percentLabel(id, pct) {
  return `${typeLabel(id)} ${pct > 0 ? "+" : ""}${pct}%`;
}

/** Custom-named types (and healing) an actor is immune to, from this module or typed into PF1's own immunities. */
function customImmunities(actor, incoming = null) {
  const out = new Set();
  for (const type of [...(actor?.system?.traits?.di?.custom ?? []), ...(incoming?.di ?? [])]) {
    const key = typeKey(type);
    if (key === healingKey() || !pf1.registry.damageTypes.get(key)) out.add(key);
  }
  return out;
}

/** DR / ER entries in PF1's own format ({ amount, operator, types }), from scratch data + extras. */
function derivedResistances(actor, type, extraValues = null) {
  const values = {};
  for (const [k, amount] of Object.entries(actor?.system?.[SCRATCH]?.[type] ?? {})) {
    values[type === "eres" ? decodeKey(k) : k] = amount;
  }
  const stack = stackResistances(type);
  for (const [k, amount] of Object.entries(extraValues ?? {})) {
    if (!(amount > 0)) continue;
    values[k] = stack ? (values[k] ?? 0) + amount : Math.max(values[k] ?? 0, amount);
  }
  return Object.entries(values)
    .filter(([, amount]) => amount > 0)
    .map(([k, amount]) => {
      const { types, operator } = type === "dr" ? parseDrKey(k) : { types: k === "none" ? [] : [k], operator: true };
      return { amount, operator, types };
    });
}

/** Actors whose derived entries are currently written into traits (so nothing adds them twice). */
const injectedActors = new Set();

/** Per-attack extra values (Incoming items) for an actor while PF1 reads its defenses: actor -> { dr, eres }. */
const tempExtras = new Map();

const resKind = (type) => (type === "er" ? "eres" : type);

/** One of this module's entries in PF1 v12's format (types is a Set). Marked so it can be found again (PF1 drops keys starting with "_" when it copies entries). */
const toPf1Entry = (entry) => ({
  amount: entry.amount,
  formula: `${entry.amount}`,
  operator: entry.operator,
  types: new Set(entry.types),
  pf1rbxr: entry,
});

/** Append this module's entries (passive + any per-attack extras) to a PF1 resistance list. */
function addDerived(actor, kind, list) {
  if (!actor || injectedActors.has(actor)) return list;
  const entries = derivedResistances(actor, kind, tempExtras.get(actor)?.[kind]).map(toPf1Entry);
  if (!entries.length) return list;
  const full = [...(Array.isArray(list) ? list : []), ...entries];
  // Keep the hidden links to the actor, which Shou PF1 Defense Changes also puts on these lists.
  for (const link of Object.getOwnPropertySymbols(list ?? {})) {
    if (Array.isArray(list) && link !== TRAIT_ACTOR) Object.defineProperty(full, link, { value: list[link], configurable: true });
  }
  return full;
}

/** Run fn while `extraValues` count as part of actor's `type` resistances. */
function withExtraResistances(actor, type, extraValues, fn) {
  const kind = resKind(type);
  if (!actor || !extraValues || !Object.keys(extraValues).length) return fn();
  const prev = tempExtras.get(actor);
  tempExtras.set(actor, { ...prev, [kind]: extraValues });
  try {
    return fn();
  } finally {
    if (prev) tempExtras.set(actor, prev);
    else tempExtras.delete(actor);
  }
}

/**
 * PF1 v12 handles any number of types per entry, but always treats DR types as "or" (any one of
 * them bypasses it). For this module's "and" DR (the attack needs all of the types), recompute
 * whether the entry is active and relabel it.
 */
function fixApplyDamageResistances(dialog, results, type) {
  if (!Array.isArray(results) || type !== "dr") return;
  const instances = dialog.instances ?? [];
  const common = new Set();
  if (dialog.isMagic) common.add("magic");
  for (const m of dialog.materials ?? []) common.add(m);
  const iTypes = (inst) => new Set([...(inst.typeIds ?? inst.types ?? []), ...common]);
  for (const res of results) {
    const entry = res?.pf1rbxr;
    if (!entry || entry.operator !== false || entry.types.length < 2) continue;
    const ids = [...(res.typeIds ?? entry.types)];
    res.label = resistLabel(entry, type);
    // Bypassed only by an instance that has every listed type.
    res.active = !instances.length || instances.some((inst) => !ids.every((t) => iTypes(inst).has(t)));
    res.disabled = !res.active;
  }
}

Hooks.once("init", () => {
  if (!globalThis.libWrapper) {
    Hooks.once("ready", () =>
      ui.notifications.error(`${ID}: libWrapper is required for DR and energy resistance bonuses.`)
    );
    return;
  }

  // Apply damage (and anything else asking for an actor's defenses) reads ActorPF#getDefenses.
  libWrapper.register(
    ID,
    "pf1.documents.ActorPF.prototype.getDefenses",
    function (wrapped, ...args) {
      const defs = wrapped(...args);
      if (!defs) return defs;
      return { ...defs, dr: addDerived(this, "dr", defs.dr), er: addDerived(this, "eres", defs.er) };
    },
    "WRAPPER"
  );

  // Sheets format the prepared traits.dr / traits.eres lists, which carry a link to their actor.
  libWrapper.register(
    ID,
    "pf1.utils.internal.parseResistances",
    function (wrapped, res, type, ...rest) {
      const actor = res?.[TRAIT_ACTOR];
      return wrapped(actor ? addDerived(actor, res[TRAIT_KIND], res) : res, type, ...rest);
    },
    "WRAPPER"
  );

  // The dialog adds per-attack Incoming defenses, and fixes "and" DR.
  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype.getResistances",
    function (wrapped, actor, type = "dr", defs, ...rest) {
      const extra = incomingDefensesFor(this, actor)?.[resKind(type)];
      const result = withExtraResistances(actor, type, extra, () =>
        wrapped(actor, type, extra ? actor.getDefenses() : defs, ...rest)
      );
      try {
        fixApplyDamageResistances(this, result, type);
      } catch (err) {
        console.error(`${ID} | resistance post-processing failed`, err);
      }
      return result;
    },
    "WRAPPER"
  );
});

const TRAIT_ACTOR = Symbol("pf1rbxr.actor");
const TRAIT_KIND = Symbol("pf1rbxr.kind");

// ---------------------------------------------------------------------------------------------
// Incoming defenses: DR / resistance / immunity / vulnerability (and AC / CMD) on an Incoming item
// apply only against attacks matching the item's other targets, e.g. "vulnerable to slashing from
// swords". Damage defenses are checked in PF1's apply-damage dialog, which knows the attacking
// action. AC / CMD bonuses become a penalty on a matching attacker's roll.
// ---------------------------------------------------------------------------------------------

function evalFormula(formula, rollData) {
  if (formula == null || formula === "") return 0;
  if (!isNaN(formula)) return Number(formula);
  try {
    return pf1.dice.RollPF.safeRollSync(`${formula}`, rollData, undefined, { suppressError: true }).total || 0;
  } catch {
    return 0;
  }
}

/** { dr: {id: n}, eres: {id: n}, di: Set, dv: {id: percent} } granted by `defender`'s Incoming items vs `action`. */
function computeIncomingDefenses(defender, action) {
  const out = { dr: {}, eres: {}, di: new Set(), dv: {} };
  const attacker = action?.actor;
  if (!attacker || !incomingKey() || attacker === defender) return out;
  const items = defender.itemFlags?.boolean?.[incomingKey()]?.sources ?? [];

  for (const item of items) {
    const kinds = registered.filter((r) => ["dr", "eres", "di", "dv"].includes(r.def.kind) && item.hasItemBooleanFlag(r.Bonus.key));
    if (!kinds.length) continue;
    if (!incomingApplies(item, attacker, action, item[RB]?.targets)) continue;

    let rd;
    for (const { Bonus, def } of kinds) {
      const chosen = flag(item, `${Bonus.key}-chosen`) ?? [];
      if (!chosen.length) continue;
      if (def.kind === "di") {
        for (const id of typeKeys(chosen)) out.di.add(id);
        continue;
      }
      rd ??= { ...item.getRollData(), attacker: attacker.getRollData(), defender: defender.getRollData() };
      if (def.kind === "dv") {
        const pct = evalFormula(flag(item, `${Bonus.key}-formula`) || "50", rd);
        if (pct) for (const id of typeKeys(chosen)) out.dv[id] = (out.dv[id] ?? 0) + pct;
        continue;
      }
      const amount = evalFormula(flag(item, `${Bonus.key}-formula`), rd);
      if (!(amount > 0)) continue;
      const keys = def.kind === "dr" ? [drKey(chosen, flag(item, `${Bonus.key}-operator`))].filter(Boolean) : typeKeys(chosen);
      for (const k of keys) {
        const cur = out[def.kind][k] ?? 0;
        out[def.kind][k] = stackResistances(def.kind) ? cur + amount : Math.max(cur, amount);
      }
    }
  }
  return out;
}

/** Cached per apply-damage dialog and target. */
const dialogCache = new WeakMap();
function incomingDefensesFor(dialog, defender) {
  const action = dialog?.options?.action ?? dialog?.extraOptions?.action;
  if (!action || !defender) return null;
  let perDialog = dialogCache.get(dialog);
  if (!perDialog) dialogCache.set(dialog, (perDialog = new Map()));
  if (!perDialog.has(defender)) {
    try {
      perDialog.set(defender, computeIncomingDefenses(defender, action));
    } catch (err) {
      console.error(`${ID} | incoming defenses failed for ${defender.name}`, err);
      perDialog.set(defender, null);
    }
  }
  return perDialog.get(defender);
}

/**
 * Percent per type for a target: the actor's own PF1 vulnerabilities count +50%, this module's
 * passive Vulnerability / Resistance bonuses and matching Incoming ones add their percent.
 * excludeNative: something else already applied the actor's own vulnerabilities to registered types
 * (nothing else does custom names).
 */
function vulnerabilityPercents(dialog, actor, { excludeNative = false, handled = null } = {}) {
  const out = {};
  if (!actor) return out;
  for (const type of actor._source?.system?.traits?.dv ?? []) {
    const id = typeKey(type);
    if (!id || handled?.has(id) || (excludeNative && pf1.registry.damageTypes.get(id))) continue;
    out[id] = (out[id] ?? 0) + 50;
  }
  // Custom names from Defense Changes: PF1 has no vulnerability for those itself.
  for (const name of game.modules.get("shou-pf1-defense-changes")?.api?.customVulnerabilities?.(actor) ?? []) {
    const id = typeKey(name);
    out[id] = (out[id] ?? 0) + 50;
  }
  for (const source of [passivePercents(actor), incomingDefensesFor(dialog, actor)?.dv ?? {}]) {
    for (const [id, pct] of Object.entries(source)) out[id] = (out[id] ?? 0) + pct;
  }
  return out;
}

/** Percent change for one damage instance (types: Set or array). Several matching types add up. */
function instancePercent(pcts, types) {
  let pct = 0;
  for (const key of typeKeys(types)) pct += pcts[key] ?? 0;
  return pct;
}

const applyPercent = (value, pct) => Math.max(0, Math.floor((value * (100 + pct)) / 100));

/** Percent change to healing an actor receives (-100 if immune). */
function healingPercent(actor, action, dialog = { options: { action } }) {
  if (customImmunities(actor, incomingDefensesFor(dialog, actor)).has(healingKey())) return -100;
  return applyVulnerabilities() ? (vulnerabilityPercents(dialog, actor)[healingKey()] ?? 0) : 0;
}

/**
 * Immunity and resistance to custom-named types, for parts PF1 Automate Damage has finished with: it
 * only knows registered types. Changes the parts' values, by the same rules as the apply-damage dialog.
 */
function applyCustomDefenses(actor, parts, incoming) {
  const registered = (key) => !!pf1.registry.damageTypes.get(key);
  const immune = customImmunities(actor, incoming);
  const standard = actor.system.traits?.di?.standard ?? new Set();
  for (const p of parts) {
    if (p.keys.some((k) => immune.has(k)) && p.keys.every((k) => immune.has(k) || standard.has(k))) p.value = 0;
  }
  const extra = injectedActors.has(actor) ? null : incoming?.eres;
  const entries = withExtraResistances(actor, "er", extra, () => actor.getDefenses()?.er ?? [])
    .map((e) => ({ left: Number(e.amount) || 0, keys: [...typeKeys(e.types)] }))
    .filter((e) => e.left > 0 && e.keys.some((k) => !registered(k)))
    .sort((a, b) => b.left - a.left);
  const stacks = game.modules.get("shou-pf1-defense-changes")?.api?.stacksER?.() ?? true;
  for (const e of entries) {
    for (const p of parts) {
      if (!(p.value > 0) || (p.resisted && !stacks)) continue;
      const hit = e.keys.filter((k) => p.keys.includes(k));
      if (!hit.length || hit.some(registered)) continue; // Automate Damage did it
      const reduced = Math.min(e.left, p.value);
      p.value -= reduced;
      e.left -= reduced;
      p.resisted = true;
      if (!e.left) break;
    }
  }
}

// For modules that work out damage themselves (Typed Health over Time). Percentages from this module
// and custom-named vulnerabilities only: they apply the actor's own PF1 vulnerabilities. They then
// pass { pf1rbxrDone: true } to applyDamage so nothing is applied twice.
Hooks.once("init", () => {
  game.modules.get(ID).api = {
    healingPercent,
    /** Custom damage names in use: Map of lowercase name to name as typed. */
    customTypeNames: knownCustomTypes,
    damagePercent: (actor, types, action) =>
      applyVulnerabilities()
        ? instancePercent(vulnerabilityPercents({ options: { action } }, actor, { excludeNative: true }), types)
        : 0,
  };
});

// Quick apply (plain click on a damage button) skips PF1's dialog and all of its defense math.
//
//  - Without PF1 Automate Damage: run PF1's own apply-damage calculation headless (the dialog's
//    constructor computes everything without rendering), so a plain click gets exactly what
//    shift-click shows: immunity, DR, energy resistance, hardness, this module's percentages and
//    Incoming defenses.
//  - With PF1 Automate Damage handling the click: it already did immunity / DR / resistance /
//    hardness and the actor's own PF1 vulnerabilities (x1.5), so only this module's percentages
//    are added on top, to what is left of each part (Shou's copy of Automate Damage passes that
//    along as options.pf1adParts; other copies only give the total, which is split by the rolls).
//
// Healing has no defenses to work out, so only the Healing percentage applies to it.
//
// PF1 strips per-part amounts when it clones the damage parts for a quick apply, so the parts are
// rebuilt from the chat message's stored rolls and scaled to the value being applied (Apply Half).

function rawDamageParts(options) {
  const parts = [];
  const cm = options.message;
  const attack = cm?.systemRolls?.attacks?.[Number(options.attackIndex)];
  const add = (rolls) => {
    for (const dmg of rolls?.rolls ?? rolls ?? []) {
      const types = dmg.damageType?.types ?? new Set();
      parts.push({ value: Number(dmg.total ?? 0), types });
    }
  };
  const clustered = options.flags?.["pf1-automate-damage"]?.clusteredShots;
  if (clustered) {
    const attacks = (clustered.message?.systemRolls ?? cm?.systemRolls)?.attacks;
    const hits = new Map(); // a critical is listed twice
    for (const hit of clustered.criticalHits ?? []) hits.set(`${hit.index}`, hit);
    for (const [index, hit] of hits) {
      if (hit.normalDamage) add(attacks?.[Number(index)]?.damage);
      if (hit.criticalDamage) add(attacks?.[Number(index)]?.critDamage);
    }
  } else if (attack) {
    add(attack.damage);
    if (options.isCritical) add(attack.critDamage);
  }
  if (!parts.length) {
    for (const i of options.instances ?? []) parts.push({ value: Number(i.value ?? i.total ?? 0), types: i.types ?? new Set() });
  }
  if (parts.length === 1 && !(parts[0].value > 0)) parts[0].value = Number(options.value) || 0;
  return parts.filter((p) => p.value > 0);
}

/** Scale parts so they add up to `value` (keeps proportions; remainder goes to the largest part). */
function scaleParts(parts, value) {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  if (!total || total === value) return parts;
  const scaled = parts.map((p) => ({ ...p, value: Math.floor((p.value * value) / total) }));
  const diff = value - scaled.reduce((sum, p) => sum + p.value, 0);
  if (diff && scaled.length) scaled.reduce((a, b) => (b.value > a.value ? b : a)).value += diff;
  return scaled;
}

const automateDamageHandles = () =>
  !!game.modules.get("pf1-automate-damage")?.active && (canvas?.tokens?.controlled?.length ?? 0) > 0;

/** Full PF1 apply-damage math for one actor, without showing the dialog. Returns the final damage. */
function headlessDamage(actor, options, parts) {
  const instances = parts.map((p) => {
    const part = new pf1.models.action.DamagePartModel({ types: [...p.types] });
    part.value = p.value;
    return part;
  });
  const app = new pf1.applications.ApplyDamage({
    value: options.value,
    reduction: 0,
    instances,
    targets: [actor],
    action: options.action,
    item: options.item,
    message: options.message,
    attackIndex: options.attackIndex,
    reference: options.reference,
    isCritical: options.isCritical,
    critMult: options.critMult,
    material: options.material,
    asNonlethal: options.asNonlethal,
    asWounds: options.asWounds,
  });
  const target = app.targets?.get(actor.uuid) ?? [...(app.targets?.values?.() ?? [])][0];
  if (!target) return null;
  return { total: Math.max(0, Math.floor(target.total ?? target.value ?? 0)), reduction: target.reduction };
}

onPf1Hook("pf1ApplyDamage", (actor, options) => {
  try {
    if (options.dialog || options.pf1rbxrDone) return; // already did it
    if (options.value < 0) {
      const pct = healingPercent(actor, options.action);
      if (pct) options.value = -applyPercent(-options.value, pct);
      return;
    }
    if (options._pf1AutomateDamageDialog || !(options.value > 0)) return;

    const parts = scaleParts(rawDamageParts(options), Number(options.value));

    if (automateDamageHandles()) {
      // Automate Damage already handled everything except this module's percentages.
      const dialog = { options: { action: options.action } };
      const incoming = incomingDefensesFor(dialog, actor);
      const pcts = applyVulnerabilities() ? vulnerabilityPercents(dialog, actor, { excludeNative: true }) : {};
      const before = options.value;
      if (options.pf1adParts) {
        // Same types are one instance, as in the dialog, so rounding matches.
        const merged = new Map();
        for (const p of options.pf1adParts) {
          const key = [...typeKeys(p.types)].sort().join("|");
          const same = merged.get(key);
          if (same) same.value += p.value;
          else merged.set(key, { ...p, keys: [...typeKeys(p.types)] });
        }
        applyCustomDefenses(actor, [...merged.values()], incoming);
        options.value = [...merged.values()].reduce((sum, p) => sum + applyPercent(p.value, instancePercent(pcts, p.types)), 0);
      } else {
        const total = parts.reduce((sum, p) => sum + p.value, 0);
        if (!total) return;
        const immune = customImmunities(actor, incoming);
        const percent = (p) =>
          p.types && [...typeKeys(p.types)].length && [...typeKeys(p.types)].every((k) => immune.has(k)) ? -100 : instancePercent(pcts, p.types);
        const weighted = parts.reduce((sum, p) => sum + p.value * percent(p), 0) / total;
        options.value = applyPercent(before, weighted);
      }
      if (options.value !== before) console.debug(`${ID} | ${actor.name} (Automate Damage): ${before} -> ${options.value}`);
      return;
    }

    if (!quickApplyDefenses()) return;
    const result = headlessDamage(actor, options, parts);
    if (!result) return;
    const before = options.value;
    options.value = result.total;
    console.debug(`${ID} | ${actor.name}: ${before} -> ${options.value}`, result.reduction);
  } catch (err) {
    console.error(`${ID} | quick-apply defenses failed; applying raw damage`, err);
  }
});

/** Footnote lines naming targets' vulnerabilities / resistances that this attack's damage hits. */
function vulnerabilityFootnotes(actionUse) {
  if (!applyVulnerabilities() || !footnoteVulnerabilities()) return [];
  const action = actionUse.shared?.action ?? actionUse.action;
  if (!action?.hasDamage) return [];
  let attackTypes = new Set();
  if (action.isHealing) attackTypes.add(healingKey());
  else {
    try {
      attackTypes = typeKeys(rb?.utils.getActionDamageTypes?.(action)); // includes types from Roll Bonuses damage
    } catch {}
    for (const part of action.damage?.parts ?? []) for (const t of typeKeys(part.types)) attackTypes.add(t);
  }

  const lines = [];
  const shared = actionUse.shared?.targets; // a Set in PF1 v12
  const targets = shared?.size || shared?.length ? shared : [...(game.user?.targets ?? [])];
  for (const token of targets) {
    const actor = token.actor;
    if (!actor || actor === actionUse.actor) continue;
    const pcts = vulnerabilityPercents({ options: { action } }, actor);
    const hits = Object.entries(pcts).filter(([id, p]) => p && (attackTypes.size ? attackTypes.has(id) : id !== healingKey()));
    if (!hits.length) continue;
    const parts = hits.map(([id, p]) => percentLabel(id, p));
    lines.push({ text: `${token.name ?? actor.name}: ${parts.join(", ")}` });
  }
  return lines;
}

/** AC / CMD from an Incoming item, as a penalty on a matching attacker's roll. */
const AC_TARGETS = ["ac", "aac", "sac", "nac", "tac", "ffac"];
const CMD_TARGETS = ["cmd", "ffcmd"];
function incomingDefensePenalties(actionUse, flip) {
  const bonus = registered.find((r) => r.def.kind === "bonus");
  if (!bonus || !flip) return [];
  const isManeuver = ["mcman", "rcman"].includes(actionUse.shared?.action?.actionType);
  const relevant = isManeuver ? CMD_TARGETS : AC_TARGETS;
  const parts = [];
  for (const item of flip.items) {
    if (!item.hasItemBooleanFlag(bonus.Bonus.key)) continue;
    const chosen = flag(item, `${bonus.Bonus.key}-chosen`) ?? [];
    if (!chosen.some((t) => relevant.includes(t))) continue;
    if (!incomingApplies(item, actionUse.actor, actionUse, flip.savedTargets.get(item))) continue;
    const rd = { ...item.getRollData(), attacker: flip.attackerData, defender: flip.ownerData.get(item) ?? {} };
    const value = evalFormula(flag(item, `${bonus.Bonus.key}-formula`), rd);
    if (value) parts.push(`${-value}[${item.name.replace(/[\[\]]/g, "")}]`);
  }
  return parts;
}

onPf1Hook("pf1CreateActionUse", (actionUse) => {
  try {
    const flip = activeFlips.get(actionUse.actor);
    const parts = incomingDefensePenalties(actionUse, flip);
    if (parts.length) actionUse.shared.attackBonus.push(...parts);
  } catch (err) {
    console.error(`${ID} | incoming AC/CMD failed`, err);
  }
});

Hooks.once("init", () => {
  if (!globalThis.libWrapper) return;

  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype._prepareInstances",
    function (wrapped, ...args) {
      const instances = this.options.instances ?? [];
      // PF1 opens this window from the half button with the full amounts: it takes the instances over the value.
      const ratio = Number(this.options.element?.dataset?.ratio);
      if (ratio > 0 && ratio !== 1 && instances.length && this.options.value > 0) {
        scaleParts(instances.map((i) => ({ value: i.value })), this.options.value).forEach((p, i) => {
          instances[i].value = p.value;
        });
      }
      // One spelling per type name, so that PF1's own comparisons work for custom names.
      for (const i of instances) i.types = typeKeys(i.types);
      return wrapped(...args);
    },
    "WRAPPER"
  );

  // The window's own multiplier is already in the amounts it applies; PF1 would apply it again.
  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype._getTargetDamageOptions",
    function (wrapped, ...args) {
      const options = wrapped(...args);
      options.ratio = 1;
      return options;
    },
    "WRAPPER"
  );

  // Immunities / vulnerabilities from Incoming items, present only while the dialog builds targets.
  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype._prepareTargets",
    function (wrapped, ...args) {
      const added = [];
      const removed = [];
      const hidden = [];
      const isCustom = (id) => !pf1.registry.damageTypes.get(id);
      const customIds = new Set([...this.damageIds].filter(isCustom));
      for (const actor of customIds.size ? (this.options?.targets ?? []) : []) {
        // PF1 only checks immunities it lists by id, against the ids it knows.
        const di = actor.system?.traits?.di;
        for (const name of [...(di?.custom ?? [])]) {
          const id = typeKey(name);
          if (!customIds.has(id) || !di.standard) continue;
          di.custom.delete(name);
          removed.push([di.custom, name]);
          if (!di.standard.has(id)) {
            di.standard.add(id);
            added.push([di.standard, id]);
          }
        }
        // PF1 skips energy resistance when no damage has an energy type.
        const er = actor.getDefenses()?.er ?? [];
        const extra = Object.keys(incomingDefensesFor(this, actor)?.eres ?? {});
        const resisted = typeKeys([...er.flatMap((e) => [...(e.types ?? [])]), ...extra]);
        if (!hidden.length && [...customIds].some((id) => resisted.has(id))) {
          const instance = this.instances.find((i) => [...i.types].some((t) => customIds.has(t)));
          Object.defineProperty(instance, "standard", {
            value: new Set([...instance.standard, { category: "energy", isEnergy: true, isPhysical: false }]),
            configurable: true,
            enumerable: false,
          });
          hidden.push(instance);
        }
      }
      for (const id of customIds) this.conditionalImmunities.add(id);
      for (const actor of this.options?.targets ?? []) {
        const incoming = incomingDefensesFor(this, actor);
        if (!incoming) continue;
        for (const kind of ["di", "dv"]) {
          const set = actor.system?.traits?.[kind]?.standard;
          if (!set) continue;
          if (kind === "dv") {
            const custom = actor.system?.traits?.dv?.custom;
            if (!custom) continue;
            for (const [id, pct] of Object.entries(incoming.dv)) {
              if (!pct) continue;
              const label = `${percentLabel(id, pct)} (this attack)`;
              if (!custom.has(label)) {
                custom.add(label);
                added.push([custom, label]);
              }
            }
            continue;
          }
          for (const id of incoming.di) {
            if (!set.has(id)) {
              set.add(id);
              added.push([set, id]);
            }
          }
        }
      }
      try {
        return wrapped(...args);
      } finally {
        for (const [set, id] of added) set.delete(id);
        for (const [set, name] of removed) set.add(name);
        for (const instance of hidden) delete instance.standard;
        for (const instance of customIds.size ? this.instances : []) {
          instance.label = pf1.utils.i18n.join([...instance.types].map(typeLabel), "u", true);
        }
        for (const target of customIds.size ? (this.targets ?? []) : []) {
          for (const i of target.di) if (customIds.has(i.id)) i.label = typeLabel(i.id);
        }
      }
    },
    "WRAPPER"
  );

  // PF1 lets any one listed type bypass DR; this module's "and" DR needs all of them. Its energy
  // resistance only looks at energy types, so check custom names here.
  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype._isReducedBy",
    function (wrapped, target, instance, reduction, dr, ...rest) {
      const entry = reduction?.pf1rbxr;
      if (!dr && !instance.isEnergy) {
        for (const id of typeKeys(reduction?.typeIds)) {
          if (!pf1.registry.damageTypes.get(id) && instance.typeIds.has(id)) return true;
        }
      }
      if (!dr || !entry || entry.operator !== false || entry.types.length < 2) {
        return wrapped(target, instance, reduction, dr, ...rest);
      }
      if (!instance.isPhysical) return false;
      const types = new Set([...(instance.typeIds ?? []), ...(this.materials ?? [])]);
      if (this.isMagic) types.add("magic");
      return !entry.types.every((id) => types.has(id));
    },
    "MIXED"
  );

  // Vulnerability / percentage resistance per damage type (PF1 itself only applies the actor's own ones).
  libWrapper.register(
    ID,
    "pf1.applications.ApplyDamage.prototype._refreshTarget",
    function (wrapped, targetId, ...rest) {
      const result = wrapped(targetId, ...rest);
      const target = this.targets?.get(targetId);
      if (!target || (!this.isHealing && !applyVulnerabilities())) return result;

      // PF1 v12 applies x1.5 itself for the vulnerabilities it lists by id.
      if (this.isHealing) {
        const pct = healingPercent(target.actor, null, this);
        if (!pct) return result;
        // Round once, on the running total.
        let raw = 0;
        let done = 0;
        for (const instance of target.instances ?? []) {
          raw += instance.total || 0;
          instance.total = applyPercent(raw, pct) - done;
          done += instance.total;
        }
        target.reduction.total += raw - done;
        target.value = target.total = done;
        target.dv = [{ label: percentLabel(healingKey(), pct), active: true, disabled: true }];
        target.haveDIV = true;
        return result;
      }

      const handled = new Set((target.dv ?? []).map((v) => v.id).filter(Boolean));
      const pcts = vulnerabilityPercents(this, target.actor, { handled });
      const listed = Object.keys(pcts).filter((id) => pcts[id]);
      if (!listed.length) return result;

      let delta = 0;
      for (const instance of target.instances ?? []) {
        if (instance.immune || !(instance.total > 0)) continue;
        const pct = instancePercent(pcts, instance.typeIds ?? instance.types);
        if (!pct) continue;
        const next = applyPercent(instance.total, pct);
        delta += next - instance.total;
        instance.total = next;
      }
      if (delta) {
        target.value = target.instances.reduce((sum, i) => sum + (i.total || 0), 0);
        target.total = target.value;
        target.reduction.vulnerable = delta;
        // The dialog applies (value - reduction.total); a negative reduction adds damage.
        target.reduction.total -= delta;
      }
      for (const v of target.dv ?? []) {
        const custom = v.id || v._pf1rbxrLabeled ? 0 : pcts[typeKey(v.label ?? "")];
        if (custom) {
          // A custom name PF1 only lists as a note, but which was applied above.
          Object.assign(v, { active: true, disabled: true, label: `${v.label} (${custom > 0 ? "+" : ""}${custom}%)`, _pf1rbxrLabeled: true });
          continue;
        }
        const pct = pcts[v.id];
        if (!v.id || !pct || v._pf1rbxrLabeled) continue;
        v.label = `${v.label} (${pct > 0 ? "+" : ""}${pct}%)`;
        v._pf1rbxrLabeled = true;
      }
      return result;
    },
    "WRAPPER"
  );
});

// ---------------------------------------------------------------------------------------------
// PF1 Automate Damage reads DR / energy resistance straight from actor.system.traits (arrays in
// PF1 v12), where this module's entries are never stored. While it handles a plain click, add them temporarily
// (passive + Incoming vs this attack), plus Incoming immunities, then restore.
// ---------------------------------------------------------------------------------------------

Hooks.once("init", () => {
  if (!globalThis.libWrapper) return;
  libWrapper.register(
    ID,
    "pf1.documents.ActorPF.applyDamage",
    async function (wrapped, value = 0, options = {}, ...rest) {
      const dialogOpt = options?.dialog ?? options?.forceDialog;
      const skipsDialog =
        typeof dialogOpt === "boolean"
          ? !dialogOpt
          : pf1.utils.internal.getSkipDialog("skipApplyDamageDialogs", options?.event?.shiftKey);
      if (!skipsDialog || !automateDamageHandles() || !(value > 0)) return wrapped(value, options, ...rest);

      const actors = new Set(
        [...(options?.targets ?? []), ...(canvas?.tokens?.controlled ?? [])]
          .map((t) => t?.actor ?? t)
          .filter((a) => a instanceof Actor && a.system?.traits)
      );
      const restore = [];
      for (const actor of actors) {
        if (injectedActors.has(actor)) continue;
        let incoming = null;
        try {
          incoming = options?.action ? computeIncomingDefenses(actor, options.action) : null;
        } catch (err) {
          console.error(`${ID} | incoming defenses failed for ${actor.name}`, err);
        }
        for (const type of ["dr", "eres"]) {
          const res = actor.system.traits[type];
          if (!Array.isArray(res)) continue;
          const entries = derivedResistances(actor, type, incoming?.[type]).map(toPf1Entry);
          if (!entries.length) continue;
          const length = res.length;
          res.push(...entries);
          restore.push(() => res.splice(length));
        }
        const di = actor.system.traits.di?.standard;
        for (const id of incoming?.di ?? []) {
          if (di && !di.has(id)) {
            di.add(id);
            restore.push(() => di.delete(id));
          }
        }
        injectedActors.add(actor);
        restore.push(() => injectedActors.delete(actor));
      }
      try {
        return await wrapped(value, options, ...rest);
      } finally {
        for (const undo of restore.reverse()) undo();
      }
    },
    "WRAPPER"
  );
});
