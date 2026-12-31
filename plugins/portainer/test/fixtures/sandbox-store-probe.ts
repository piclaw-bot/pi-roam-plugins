// A local contract installed only in the staged upgrade test, never in the shipped facet.
import { method, obj, str, unknown } from "@earendil-works/pi-roam/v1";
import { portainerPlugin } from "../../plugin.ts";

export const SandboxStoreProbe = portainerPlugin.local("sandbox-store-probe", {
	version: 1,
	params: {},
	members: {
		getValue: method(obj({ machine: str() }), unknown()),
		setValue: method(obj({ machine: str(), value: unknown() })),
		getRegistry: method(obj({}), unknown()),
		setRegistry: method(obj({ value: unknown() })),
	},
});
