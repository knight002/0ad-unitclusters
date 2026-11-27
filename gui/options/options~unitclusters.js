/**
 * Unit Clusters — options page hook (mod).
 * Adds this mod's settings to the in-game Options page, following the same
 * proxy pattern QuickStart uses.
 */

init = new Proxy(init, {
	apply: function (target, thisArg, args)
	{
		var ret = target(...args);

		try
		{
			var options = Engine.ReadJSONFile("gui/options/options~unitclusters.json");
			g_Options = g_Options.concat(options);

			placeTabButtons(
				g_Options,
				false,
				g_TabButtonHeight,
				g_TabButtonDist,
				selectPanel,
				displayOptions
			);

			var prefix = "unitclusters.";
			var defaults = {};
			options.forEach(function (category)
			{
				category.options.forEach(function (option)
				{
					if ("val" in option)
						defaults[option.config] = String(option.val);
				});
			});
			Object.keys(defaults).forEach(function (key)
			{
				if (!Engine.ConfigDB_GetValue("user", key))
					Engine.ConfigDB_CreateValue("user", key, defaults[key]);
			});
			Engine.ConfigDB_SaveChanges("user");
		}
		catch (e) {}

		return ret;
	}
});
