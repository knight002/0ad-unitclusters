/**
 * Unit Clusters — simulation side.
 *
 * All clustering and fog handling happens on the SERVER (per player), using the
 * engine's authoritative per-player line-of-sight check (RangeManager.
 * GetLosVisibility), so we never expose the true position of a fog-of-war unit
 * to the client. We then place a CLIENT-LOCAL marker entity (ring + count
 * badge) on each cluster centroid. Client-local entities are created exactly
 * the way the vanilla target marker is (Engine.AddLocalEntity + Position.JumpTo
 * + SetOwner — see GuiInterface.AddTargetMarker), which makes this:
 *   - multiplayer-safe  (no shared/networked state, no extra traffic)
 *   - fog-of-war safe   (only units the player can actually see are clustered)
 *   - fork-free         (reuses stock renderers and primitives)
 *
 * We extend the existing "GuiInterface" component (the same pattern the stock
 * rally points / status bars use) and reuse the standard exposedFunctions gate
 * so the GUI can reach the helper.
 */

(function ()
{
	var badgeBase = "art/textures/selection/cluster/number_";
	var badgeMin = 20, badgeMax = 200, badgeStep = 10;

	function ucBadgeFor(count)
	{
		// Round the count DOWN to the nearest badge (understates slightly):
		// 25 -> 20, 30 -> 30, 39 -> 30, 117 -> 110. Clamp to 20..200.
		var best = Math.floor(count / badgeStep) * badgeStep;
		if (best < badgeMin)
			best = badgeMin;
		if (best > badgeMax)
			best = badgeMax;
		return badgeBase + best + ".png";
	}

	function ucRingRadius(count)
	{
		// A single unit's footprint is ~1.5u radius; a tight group of `count`
		// units roughly fills a circle whose radius grows with sqrt(count).
		var r = 3.0 + Math.sqrt(Math.max(1, count)) * 1.7;
		return Math.min(r, 45);
	}

	function ucIsMilitary(classes)
	{
		if (!classes)
			return false;
		for (var i = 0; i < classes.length; ++i)
		{
			var c = classes[i];
			if (c == "Melee" || c == "Ranged" || c == "Siege" ||
			    c == "Ship" || c == "Champion" || c == "Hero")
				return true;
		}
		return false;
	}

	/**
	 * Rough combat power of one unit: its best attack DPS plus a share of its
	 * hitpoints (defensive weight). Deliberately simple — it is used to
	 * compare clusters against each other, not to predict fights exactly.
	 */
	function ucUnitPower(e)
	{
		var power = 0;

		var cmpHealth = Engine.QueryInterface(e, IID_Health);
		if (cmpHealth)
			power += (cmpHealth.GetMaxHitpoints() || 0) * 0.2;

		var cmpAttack = Engine.QueryInterface(e, IID_Attack);
		if (cmpAttack)
		{
			var bestDps = 0;
			var types = cmpAttack.GetAttackTypes();
			for (var t = 0; t < types.length; ++t)
			{
				var type = types[t];
				var atk = cmpAttack.template && cmpAttack.template[type];
				if (!atk || !atk.Damage)
					continue;
				var dmg = (+atk.Damage.Hack || 0) +
				          (+atk.Damage.Pierce || 0) +
				          (+atk.Damage.Crush || 0);
				var interval = Math.max(1, +cmpAttack.GetRepeatTime(type) || 1);
				var dps = dmg / (interval / 1000);
				if (dps > bestDps)
					bestDps = dps;
			}
			power += bestDps;
		}
		return power;
	}

	/**
	 * Advantage ratio -> ring color.
	 *   advantage >= 1.5  -> fully green  (you are clearly stronger)
	 *   advantage <= 0.67 -> fully red    (you are clearly weaker)
	 *   in between        -> linear blend green->red
	 */
	function ucAdvantageColor(adv)
	{
		var lo = 1 / 1.5, hi = 1.5;
		var t = (adv - lo) / (hi - lo);
		if (t < 0)
			t = 0;
		else if (t > 1)
			t = 1;
		// red (230, 60, 60) -> green (90, 220, 90). Four components (RGBA) —
		// AddSprite expects the full "r g b a" color string.
		var r = Math.round(230 - 140 * t);
		var g = Math.round(60 + 160 * t);
		var b = Math.round(60 + 30 * t);
		return r + " " + g + " " + b + " 255";
	}

	/**
	 * Compute clusters of units the given player can currently see.
	 *
	 * Uses union-find "single-linkage" (chain-linkage) clustering: two units
	 * that are within `radius` of each other are linked, and a cluster is any
	 * connected group of linked units. This is deliberately GREEDY — nearby
	 * sub-groups that are each within `radius` of a unit in the main group get
	 * merged into one single cluster rather than split into two. A cluster is
	 * kept only if it holds at least `minCount` units; its centre is the mean
	 * of its members and its ring covers the full spread of those members.
	 *
	 * Returns [{ x, z, count, owner, radius }] (each cluster is single-owner).
	 */
	function ucComputeClusters(player, minCount, radius)
	{
		var cmpRangeManager = Engine.QueryInterface(SYSTEM_ENTITY, IID_RangeManager);
		var all = cmpRangeManager.GetNonGaiaEntities();

		// Collect the fog-gated, visible, military units.
		var n = 0;
		var xs = [], zs = [], owners = [], powers = [];
		for (var i = 0; i < all.length; ++i)
		{
			var e = all[i];
			if (cmpRangeManager.GetLosVisibility(e, player) != "visible")
				continue;

			var cmpOwnership = Engine.QueryInterface(e, IID_Ownership);
			if (!cmpOwnership)
				continue;
			var owner = cmpOwnership.GetOwner();
			if (owner == INVALID_PLAYER)
				continue;

			var cmpIdentity = Engine.QueryInterface(e, IID_Identity);
			if (!ucIsMilitary(cmpIdentity ? cmpIdentity.GetClassesList() : null))
				continue;

			var cmpPosition = Engine.QueryInterface(e, IID_Position);
			if (!cmpPosition)
				continue;
			var p = cmpPosition.GetPosition();

			xs[n] = p.x;
			zs[n] = p.z;
			owners[n] = owner;
			powers[n] = ucUnitPower(e);
			++n;
		}

		if (n == 0)
			return [];

		// Union-find with path halving.
		var parent = new Array(n);
		for (var i0 = 0; i0 < n; ++i0)
			parent[i0] = i0;

		function find(a)
		{
			while (parent[a] !== a)
			{
				parent[a] = parent[parent[a]];
				a = parent[a];
			}
			return a;
		}

		function union(a, b)
		{
			var ra = find(a), rb = find(b);
			if (ra !== rb)
				parent[ra] = rb;
		}

		// Grid buckets (cell size = radius) so each unit only has to be compared
		// against units in the same or adjacent cells — O(n) in practice.
		var cell = radius;
		var grid = {};
		for (var i1 = 0; i1 < n; ++i1)
		{
			var key = Math.floor(xs[i1] / cell) + "," + Math.floor(zs[i1] / cell);
			if (!grid[key])
				grid[key] = [];
			grid[key].push(i1);
		}

		var r2 = radius * radius;
		for (var i2 = 0; i2 < n; ++i2)
		{
			var cx = Math.floor(xs[i2] / cell), cz = Math.floor(zs[i2] / cell);
			for (var gx = -1; gx <= 1; ++gx)
				for (var gz = -1; gz <= 1; ++gz)
				{
					var arr = grid[(cx + gx) + "," + (cz + gz)];
					if (!arr)
						continue;
					for (var k = 0; k < arr.length; ++k)
					{
						var j = arr[k];
						if (j <= i2)
							continue; // each pair considered once
						if (owners[i2] !== owners[j])
							continue; // never merge different players' units
						var dx = xs[i2] - xs[j], dz = zs[i2] - zs[j];
						if (dx * dx + dz * dz <= r2)
							union(i2, j);
					}
				}
		}

		// Aggregate linked units into clusters. Because linking never crosses
		// owners, every cluster is single-owner, so we just store that owner.
		var groups = {};
		var myArmyPower = 0; // total power of the viewing player's army
		for (var i3 = 0; i3 < n; ++i3)
		{
			var root = find(i3);
			var c = groups[root] || (groups[root] = {
				"x": 0, "z": 0, "size": 0, "owner": owners[i3], "power": 0,
				"minX": 1e30, "maxX": -1e30, "minZ": 1e30, "maxZ": -1e30
			});
			c.x += xs[i3];
			c.z += zs[i3];
			c.size += 1;
			c.power += powers[i3];
			if (xs[i3] < c.minX) c.minX = xs[i3];
			if (xs[i3] > c.maxX) c.maxX = xs[i3];
			if (zs[i3] < c.minZ) c.minZ = zs[i3];
			if (zs[i3] > c.maxZ) c.maxZ = zs[i3];
			if (owners[i3] == player)
				myArmyPower += powers[i3];
		}

		// Strongest enemy cluster (baseline for coloring our own clusters).
		var maxEnemyPower = 0;
		for (var r0 in groups)
		{
			var g0 = groups[r0];
			if (g0.owner != player && g0.size >= minCount && g0.power > maxEnemyPower)
				maxEnemyPower = g0.power;
		}

		var out = [];
		for (var r in groups)
		{
			var cc = groups[r];
			if (cc.size < minCount)
				continue;

			// Ring radius that truly encapsulates the group: cover the whole
			// bounding box (with a little margin), not a count-based guess.
			var halfW = (cc.maxX - cc.minX) / 2;
			var halfH = (cc.maxZ - cc.minZ) / 2;
			var spread = Math.sqrt(halfW * halfW + halfH * halfH);

			// Advantage: how the cluster stacks up against the other side.
			//   enemy cluster -> my whole army vs this cluster
			//   own cluster   -> this cluster vs the strongest enemy cluster
			// (no enemy visible => nothing to fear => full advantage)
			var adv;
			if (cc.owner == player)
				adv = maxEnemyPower > 0 ? cc.power / maxEnemyPower : 1.5;
			else
				adv = cc.power > 0 ? myArmyPower / cc.power : 0;

			out.push({
				"x": cc.x / cc.size, "z": cc.z / cc.size, "count": cc.size,
				"owner": cc.owner, "radius": spread + 1.5, "adv": adv
			});
		}
		return out;
	}

	/**
	 * Render one marker entity (owner, position, rings, badge) from a cluster.
	 * `strength` enables the green->red combat-strength ring.
	 */
	function ucRenderMarker(ent, cluster, strength)
	{
		var cmpOwnership = Engine.QueryInterface(ent, IID_Ownership);
		if (cmpOwnership)
			cmpOwnership.SetOwner(cluster.owner);

		var cmpPosition = Engine.QueryInterface(ent, IID_Position);
		if (cmpPosition)
			cmpPosition.JumpTo(cluster.x, cluster.z);

		var radius = Math.max(3.0, cluster.radius || ucRingRadius(cluster.count));

		var cmpRange = Engine.QueryInterface(ent, IID_RangeOverlayRenderer);
		if (cmpRange)
		{
			cmpRange.ResetRangeOverlays();
			// RangeOverlay textures resolve relative to art/textures/selection/.
			// (Its color is fixed by the engine to the owner's player color —
			// that is what tells you friend vs foe.)
			cmpRange.AddRangeOverlay(
				radius,
				"outline_border.png",
				"outline_border_mask.png",
				0.3
			);
		}

		var cmpOverlay = Engine.QueryInterface(ent, IID_OverlayRenderer);
		if (cmpOverlay)
		{
			cmpOverlay.Reset();

			// Combat-strength ring: green = you are stronger than this cluster,
			// red = it is stronger than you. Drawn clearly OUTSIDE the owner-color
			// ground ring so the two never blend together.
			if (strength)
			{
				var rHalf = radius * 1.15;
				cmpOverlay.AddSprite(
					"art/textures/selection/cluster/ring.png",
					{ "x": -rHalf, "y": 0 },
					{ "x": rHalf, "y": 2 * rHalf },
					{ "x": 0, "y": 0.15, "z": 0 },
					ucAdvantageColor(cluster.adv || 1)
				);
			}

			// Count badge, framed by a strength-colored border (drawn first so
			// the badge sits on top): the number is always white and readable.
			var half = 1.8;
			var size = 3.6;
			var lift = 4.5;
			if (strength)
			{
				cmpOverlay.AddSprite(
					"art/textures/selection/cluster/disc.png",
					{ "x": -2.2, "y": -0.4 },
					{ "x": 2.2, "y": 4.0 },
					{ "x": 0, "y": lift, "z": 0 },
					ucAdvantageColor(cluster.adv || 1)
				);
			}
			cmpOverlay.AddSprite(
				ucBadgeFor(cluster.count),
				{ "x": -half, "y": 0 },
				{ "x": half, "y": size },
				{ "x": 0, "y": lift, "z": 0 },
				"255 255 255 255"
			);
		}
	}

	/**
	 * Reconcile the client-local marker entities with the cluster list.
	 *
	 * Markers are matched to clusters by NEAREST CENTROID (not by array index)
	 * so a marker keeps tracking the same cluster even when the cluster list
	 * reorders, and a cluster whose size wobbles around the minimum is not
	 * torn down and rebuilt every tick (which is what made the badge flicker).
	 * Hysteresis: a new cluster needs `minCount` units, but an existing marker
	 * is kept while its cluster stays above a lower bound, so it stops flickering.
	 */
	function ucApply(player, clusters, minCount, strength)
	{
		var state = this._uc || (this._uc = { "markers": [] });
		var markers = state.markers; // array of { ent, x, z }

		var keepBound = Math.max(2, (minCount || 2) * 0.6);
		var maxMatchSq = 50 * 50; // a marker may follow its cluster up to this far

		// 1) Match each existing marker to its nearest still-available cluster.
		var used = {};
		for (var m = 0; m < markers.length; ++m)
		{
			var mk = markers[m];
			if (!mk || !mk.ent || !Engine.QueryInterface(mk.ent, IID_Position))
			{
				if (mk && mk.ent)
					Engine.DestroyEntity(mk.ent);
				markers[m] = null;
				continue;
			}

			var bestC = -1, bestD = Infinity;
			for (var c = 0; c < clusters.length; ++c)
			{
				if (used[c])
					continue;
				if (clusters[c].count < keepBound)
					continue;
				var dx = clusters[c].x - mk.x, dz = clusters[c].z - mk.z;
				var d = dx * dx + dz * dz;
				if (d < bestD)
				{
					bestD = d;
					bestC = c;
				}
			}

			if (bestC != -1 && bestD <= maxMatchSq)
			{
				used[bestC] = true;
				mk.x = clusters[bestC].x;
				mk.z = clusters[bestC].z;
				mk.cluster = clusters[bestC];
			}
			else
			{
				mk.cluster = null; // no cluster near -> will be removed
			}
		}

		// 2) Create markers for clusters that no marker is tracking yet.
		for (var c2 = 0; c2 < clusters.length; ++c2)
		{
			if (used[c2])
				continue;
			if (clusters[c2].count < (minCount || 2))
				continue;
			markers.push({
				"ent": Engine.AddLocalEntity("special/unitcluster_marker"),
				"x": clusters[c2].x,
				"z": clusters[c2].z,
				"cluster": clusters[c2]
			});
		}

		// 3) Drop markers with no cluster, keep the rest, render.
		var kept = [];
		for (var m2 = 0; m2 < markers.length; ++m2)
		{
			var mk2 = markers[m2];
			if (mk2 && mk2.cluster && mk2.ent)
			{
				kept.push(mk2);
				// Only touch the renderer when something actually changed, so a
				// steady cluster is not Reset()+re-added every tick (avoids a
				// one-frame badge flicker on stable clusters).
				var cl = mk2.cluster;
				var key = (strength ? 1 : 0) + "|" + cl.owner + "|" + cl.count + "|" +
					cl.x.toFixed(1) + "," + cl.z.toFixed(1) + "|" +
					cl.radius.toFixed(1) + "|" + (cl.adv || 0).toFixed(2);
				if (mk2.key !== key)
				{
					ucRenderMarker(mk2.ent, cl, strength);
					mk2.key = key;
				}
			}
			else if (mk2 && mk2.ent)
			{
				Engine.DestroyEntity(mk2.ent);
			}
		}
		state.markers = kept;
	}

	function ucClear()
	{
		var state = this._uc;
		if (!state)
			return;
		var markers = state.markers;
		for (var i = 0; i < markers.length; ++i)
			if (markers[i] && markers[i].ent && Engine.QueryInterface(markers[i].ent, IID_Position))
				Engine.DestroyEntity(markers[i].ent);
		state.markers = [];
	}

	// Expose to the GUI through the standard gate.
	GuiInterface.prototype.exposedFunctions["UpdateUnitClusters"] = 1;

	GuiInterface.prototype.UpdateUnitClusters = function (player, cmd)
	{
		cmd = cmd || {};
		var show = cmd.show !== false;
		var minCount = Math.max(2, +(cmd.minCount || 5));
		var radius = +(cmd.radius || 8);
		var strength = cmd.strength !== false;

		var clusters = show ? ucComputeClusters(player, minCount, radius) : [];
		ucApply.call(this, player, clusters, minCount, strength);
	};

	Engine.ReRegisterComponentType(IID_GuiInterface, "GuiInterface", GuiInterface);
})();
