/**
 * Unit Clusters — GUI/session hook (mod).
 *
 * Periodically asks the simulation to (re)compute unit clusters for the local
 * player and to place the ring/badge markers. All fog handling happens on the
 * server, so this is multiplayer-safe. A hotkey (session.unitclusters.toggle)
 * is registered so the feature can be bound and toggled in-game.
 */

var g_UnitClusters = {
	"_last": 0,
	"_interval": 350
};

function unitClustersEnabled()
{
	return Engine.ConfigDB_GetValue("user", "unitclusters.show") == "true";
}

function unitClustersParams()
{
	return {
		"show": unitClustersEnabled(),
		"minCount": Math.max(2, +Engine.ConfigDB_GetValue("user", "unitclusters.mincount") || 5),
		"radius": +Engine.ConfigDB_GetValue("user", "unitclusters.radius") || 8,
		"strength": Engine.ConfigDB_GetValue("user", "unitclusters.strength") != "false"
	};
}

function unitClustersUpdate()
{
	Engine.GuiInterfaceCall("UpdateUnitClusters", unitClustersParams());
}

function toggleUnitClusters()
{
	var next = !unitClustersEnabled();
	Engine.ConfigDB_CreateAndSaveValue("user", "unitclusters.show", String(next));
	unitClustersUpdate();
}

init = new Proxy(init, {
	apply: function (target, thisArg, args)
	{
		var ret = target(...args);

		registerConfigChangeHandler(function (changes)
		{
			if (changes.has("unitclusters.show") ||
			    changes.has("unitclusters.mincount") ||
			    changes.has("unitclusters.radius") ||
			    changes.has("unitclusters.strength"))
				unitClustersUpdate();
		});

		try
		{
			Engine.SetGlobalHotkey("session.unitclusters.toggle", "Press", toggleUnitClusters);
		}
		catch (e) {}

		return ret;
	}
});

onTick = new Proxy(onTick, {
	apply: function (target, thisArg, args)
	{
		var ret = target(...args);

		var now = Date.now();
		if (now - g_UnitClusters._last >= g_UnitClusters._interval)
		{
			g_UnitClusters._last = now;
			try
			{
				unitClustersUpdate();
			}
			catch (e) {}
		}

		return ret;
	}
});
