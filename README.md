# Shou PF1 Roll Bonuses: Defenses

Adds Roll Bonuses bonus types for typed AC / CMD / save / SR bonuses, damage reduction, energy resistance, immunities and percentage vulnerabilities. It also adds an **Equipped Gear** conditional target and an **Incoming** target that turns an item's bonuses onto attacks made against its owner.

## Requirements
- Foundry VTT v12–v13
- Pathfinder 1e system (v11 or later)
- Roll Bonuses (`ckl-roll-bonuses`)
- libWrapper

Shou PF1 Defense Changes is not required. Both modules can be installed side by side.

## Installation
Install from the module browser with this manifest URL:

```
https://github.com/ScrapPlus/shou-pf1-defense-changes-rb/releases/latest/download/module.json
```

## Bonus types
Add these from the Roll Bonuses picker on an item's Advanced tab.

| Bonus | Inputs | Effect |
|---|---|---|
| Defense Bonus | formula, bonus type, targets | Typed bonus to AC (normal, armor, shield, natural, touch, flat-footed), CMD, flat-footed CMD, all saves, Fortitude, Reflex, Will or spell resistance |
| Damage Reduction | amount, bypass types, Or / And | One DR entry. With several bypass types, **Or** means any one bypasses it (DR/cold iron or good); **And** needs all of them (DR/silver and evil) |
| Energy Resistance | amount, damage types | Resistance to each chosen type, or to any custom damage name you type |
| Damage Immunity | damage types | Immunity to each chosen type, or to any custom damage name you type. Damage with several types is only stopped if all of them are covered. **Healing** means no healing |
| Damage Vulnerability / Resistance (%) | percent, damage types | Changes damage taken from those types by a percentage. Positive is vulnerability (blank = 50), negative is resistance (-50 halves). Percentages for the same type add up; -100 or lower means no damage. Pick **Healing** to change the hit points healed (-50 is half healing, 100 is double), or type any custom damage name, such as sacred |
| Condition Immunity | conditions | Immunity to each chosen condition |

- Bonuses are applied as real PF1 Changes, so they show in sheet tooltips with the item as the source, and typed bonuses stack the usual way.
- Custom names match only damage with that same name in its custom damage type box. Capitals don't matter; the icon and other custom names never count. Names already used in the world are listed to pick from.
- Healing covers hit points healed through chat card buttons, the apply window, inline rolls and health-over-time modules, not resting or typing into the HP box.
- Option lists are read from PF1's registries, so custom damage types, materials and conditions are included.
- **Always on or conditional:** with no Roll Bonuses conditional targets on the item, the bonuses apply while the item is active (equipped, buff on, feat enabled). With conditional targets, they apply when those are met, using the item's any / all toggle.
- Conditions are checked when the actor's data is prepared. Self conditions update whenever the actor changes. Token targets do not trigger an update, so avoid target-based conditions for passive defenses.
- DR and energy resistance appear in the sheet's resistance notes and the apply-damage dialog, but are never saved into the actor's own DR / resistance entries.

## Equipped Gear (conditional target)
True while you, or every token you target, has the chosen gear equipped. Choose armor, shield and weapon proficiency categories (light armor, any shield, martial weapon, ...) or base types, and type any other base type as a custom entry. **Check** picks Self or Targeted token; with more than one choice, **Match** picks Any or All.

## Incoming (target)
Put **Incoming (attacks against me)** on an item together with any Roll Bonuses bonuses. Those bonuses then apply to attacks made **against** the item's owner, never to the owner's own rolls.

- The item's other targets describe the incoming attack. Ordinary targets (weapon type, action type, ...) are checked against the attacker's action. In conditional targets, Self is the attacker and Target is the attacked token. With no other targets, every incoming attack counts.
- By default it applies only when the owner is the attacker's only target. Tick **Also affects multi-target / AoE** to apply it when several tokens are targeted; PF1 makes one roll for all targets, so the bonus then affects that whole roll.
- Formulas can use `@attacker.*` and `@defender.*` (the item's owner).
- The attack's chat card gets a footnote naming the Incoming items that applied.
- Defense bonuses on an Incoming item work against matching attacks only: AC / CMD becomes a penalty on the attacker's roll, and DR, energy resistance, immunity and vulnerability are applied in the apply-damage dialog for that attack.

## Settings
| Setting | Default |
|---|---|
| **Apply damage vulnerabilities**: apply the percentages from this module (PF1 itself applies +50% for the actor's own vulnerabilities), after immunity, DR and resistance | On |
| **Apply defenses on plain-click damage**: a plain click on a damage button runs PF1's full apply-damage calculation, as shift-click would, without the dialog. Skipped when PF1 Automate Damage handles the click | On |
| **Show vulnerabilities in attack footnotes**: lists each target's vulnerability / resistance percentages that the attack's damage types hit. Visible to everyone who can see the card | On |
| **Stack DR and energy resistance**: when off, only the highest value of each type applies (the core rule) | Off |

## PF1 Automate Damage
When PF1 Automate Damage handles a plain click, this module adds its DR, energy resistance and Incoming immunities for that calculation, then adds its own vulnerability percentages on top, to what is left of each damage type.
