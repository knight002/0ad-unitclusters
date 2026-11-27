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
		var xs = [], zs = [], owners = [];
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
		for (var i3 = 0; i3 < n; ++i3)
		{
			var root = find(i3);
			var c = groups[root] || (groups[root] = {
				"x": 0, "z": 0, "size": 0, "owner": owners[i3],
				"minX": 1e30, "maxX": -1e30, "minZ": 1e30, "maxZ": -1e30
			});
			c.x += xs[i3];
			c.z += zs[i3];
			c.size += 1;
			if (xs[i3] < c.minX) c.minX = xs[i3];
			if (xs[i3] > c.maxX) c.maxX = xs[i3];
			if (zs[i3] < c.minZ) c.minZ = zs[i3];
			if (zs[i3] > c.maxZ) c.maxZ = zs[i3];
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
			out.push({
				"x": cc.x / cc.size, "z": cc.z / cc.size, "count": cc.size,
				"owner": cc.owner, "radius": spread + 1.5
			});
		}
		return out;
	}

	/**
	 * Reconcile the client-local marker entities with the cluster list.
	 */
	function ucApply(player, clusters)
	{
		var state = this._uc || (this._uc = { "markers": [] });
		var markers = state.markers;

		for (var i = 0; i < clusters.length; ++i)
		{
			var cluster = clusters[i];
			var ent = markers[i];
			if (!ent || !Engine.QueryInterface(ent, IID_Position))
			{
				if (ent)
					markers[i] = INVALID_ENTITY;
				ent = Engine.AddLocalEntity("special/unitcluster_marker");
				markers[i] = ent;
			}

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
				// Keep the badge white for maximum digit readability; the ring
				// (tinted by owner) already conveys friend/foe. Rendered as a
				// big, readable square billboard floating above the cluster.
				var half = 1.8;
				var size = 3.6;
				var lift = 4.5;
				cmpOverlay.AddSprite(
					ucBadgeFor(cluster.count),
					{ "x": -half, "y": 0 },
					{ "x": half, "y": size },
					{ "x": 0, "y": lift, "z": 0 },
					"255 255 255 255"
				);
			}
		}

		for (var j = clusters.length; j < markers.length; ++j)
		{
			if (markers[j] && Engine.QueryInterface(markers[j], IID_Position))
				Engine.DestroyEntity(markers[j]);
			markers[j] = INVALID_ENTITY;
		}
		markers.length = clusters.length;
	}

	function ucClear()
	{
		var state = this._uc;
		if (!state)
			return;
		var markers = state.markers;
		for (var i = 0; i < markers.length; ++i)
			if (markers[i] && Engine.QueryInterface(markers[i], IID_Position))
				Engine.DestroyEntity(markers[i]);
		markers.length = 0;
	}

	// Expose to the GUI through the standard gate.
	GuiInterface.prototype.exposedFunctions["UpdateUnitClusters"] = 1;

	GuiInterface.prototype.UpdateUnitClusters = function (player, cmd)
	{
		cmd = cmd || {};
		var show = cmd.show !== false;
		var minCount = Math.max(2, +(cmd.minCount || 5));
		var radius = +(cmd.radius || 8);

		var clusters = show ? ucComputeClusters(player, minCount, radius) : [];
		ucApply.call(this, player, clusters);
	};

	Engine.ReRegisterComponentType(IID_GuiInterface, "GuiInterface", GuiInterface);
})();
