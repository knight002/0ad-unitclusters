# Unit Clusters

A [0 A.D.](https://play0ad.org) mod (target **0.28.0**) that draws a ground ring
around a cluster of units and floats a unit-count badge above it, so you can
instantly gauge how big an approaching army is — allies or enemies alike.

```
                [  110  ]        <- count badge (nearest 10, rounded down)
              .------------.
             /              \
            |  50+ units    |   <- ring, tinted by the owning player's color
             \              /
              '------------'
```

## Features

- **Cluster ring** — a ground ring that truly encapsulates every unit in the
  group (sized from the group's actual spread, not a count guess).
- **Count badge** — a large billboard above the cluster showing the size.
  Badges exist for **10, 15, then 20→200 in steps of 10**; the closest one
  is picked (8 → 10, 13 → 15, 18 → 20, 117 → 110).
- **Fog-of-war correct** — only units the local player can actually *see* are
  clustered; true positions of fogged units are never sent to the client.
- **Multiplayer-safe** — markers are *client-local* entities (the same mechanism
  as the vanilla target marker / placement preview), so there is **zero network
  traffic** and no shared state.
- **Per-player** — units are only ever linked across the same owner, so two
  armies clashing on one spot show as two separate rings, each in its own
  player color.
- **Combat strength** — *enemy* badges are framed on a red–white–green scale
  (white = even, green = your side is stronger, red = they are stronger), so
  you can tell at a glance whether to engage or back off. Your own badges
  stay white.
- **Toggles & live options** in the in-game Options page.

## How it works

All clustering runs **server-side, per player**:

1. Gather every entity the player can see
   (`RangeManager.GetLosVisibility(ent, player) == "visible"`), is owned by a
   real player, and is a military unit (`Melee` / `Ranged` / `Siege` / `Ship` /
   `Champion` / `Hero`).
2. **Greedy single-linkage clustering** with union-find: any two units of the
   *same owner* within the *cluster distance* are linked; a cluster is a whole
   connected group. This is deliberately greedy — nearby sub-groups that touch
   the main group get merged into one cluster instead of splitting.
3. A cluster is kept only if it has at least the *minimum cluster size*. Its
   center is the mean of its members; the ring radius covers its bounding box
   with a small margin.
4. The client then places one **local marker entity** per cluster (ring + badge)
   via `Engine.AddLocalEntity("special/unitcluster_marker")` and reconciles them
   each ~350 ms tick.

The mod extends the stock `GuiInterface` component and reuses the standard
`exposedFunctions` gate, exactly like the rally points / status bars.

## Settings (in-game: Options → Unit Clusters)

| Setting             | Config                  | Range     | Default | Description |
|---------------------|-------------------------|-----------|---------|-------------|
| Show unit clusters  | `unitclusters.show`     | on/off    | on  | Master toggle. |
| Color enemy badge by combat strength | `unitclusters.strength` | on/off | on | Enemy badges: red–white–green vs your nearest cluster (white = even, green = you are stronger, red = they are). Your own badges stay white. |
| Minimum cluster size| `unitclusters.mincount` | 2–50      | 5   | Only show a cluster with at least this many units. |
| Cluster distance    | `unitclusters.radius`   | 3–40      | 20  | How far apart two units may be and still link into one cluster. |

Defaults are what `options~unitclusters.json` writes on first run; the
in-code fallbacks (used if the value is missing) are 5 and 8.

## Combat strength (red ↔ white ↔ green badge frame)

Unit power = best-attack DPS + 20 % of max hitpoints, summed per cluster.
The comparison is **cluster vs its nearest opposing cluster** — the units
that would actually walk into the fight, not your whole army:

- **Enemy cluster:** `advantage = (sum of ALL my clusters within 5x the
  cluster size) / its power` — everything that could walk into the fight,
  not just the closest (no cross-map comparisons). No own cluster in view
  at all → your whole army; own clusters exist but all beyond the cap →
  white (no local benchmark).
- **Own cluster:**  always **white** (it's your own units — nothing to decide)

The badge frame uses a **diverging** scale — white is the benchmark where
both sides are evenly matched:

- `advantage = 1` → **white** (even — your forces are the benchmark)
- `advantage > 1` → **green**: the deeper, the stronger your side is
  (2× stronger → full green)
- `advantage < 1` → **red**: the deeper, the stronger the enemy cluster is
  (2× stronger than you → full red)

The *ground* ring color is fixed by the engine to the owner's player color
(which still tells you friend/foe); the strength signal is carried by the
tinted disc behind the count badge.

There is also a global hotkey `session.unitclusters.toggle` to turn the feature
on/off live.

## Files

```
mod.json
art/textures/selection/cluster/disc.png             (badge frame, tinted at runtime)
art/textures/selection/cluster/number_10.png, number_15.png
art/textures/selection/cluster/number_20.png  ...  number_200.png
simulation/templates/special/unitcluster_marker.xml
simulation/components/GuiInterface~unitclusters.js
gui/session/session~unitclusters.js
gui/options/options~unitclusters.js
gui/options/options~unitclusters.json
```

## Notes / gotchas

- Badge textures **must be power-of-two** (128×128 here); 0 A.D. rejects the
  DDS conversion otherwise and shows a gray square.
- The ring texture path resolves **relative to `art/textures/selection/`**, so
  it is passed as `outline_border.png`, not the full path.
- The count badge is always white for readability; the *ground* ring color
  (owner tint) is what conveys friend/foe.
- `OverlayRenderer.AddSprite` only accepts **4-component** `"r g b a"` color
  strings — a 3-component color silently produces no sprite at all.
