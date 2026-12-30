import {
	event,
	type FacetHost,
	lit,
	method,
	obj,
	opt,
	type PiRoamPrincipal,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess } from "@earendil-works/pi-roam/v1/worker";
import { FlintPaneClose, FlintPaneCloseEvent } from "./contract.ts";
import { flintPlugin } from "./plugin.ts";

export const FlintPaneCloseRequests = flintPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(FlintPaneCloseEvent),
		close: method(obj({ target: opt(str({ min: 1, max: 2048 })) }), obj({ closed: lit(true) })),
	},
});

export function serveFlintPaneClose(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(FlintPaneCloseRequests, (_params, self) => {
		const requested = self.events<Static<typeof FlintPaneCloseEvent>>();
		let sequence = 0;
		return {
			requested,
			close: async (args) => {
				requested.emit({ id: ++sequence, ...args });
				return { closed: true as const };
			},
		};
	});
	host.serve(
		FlintPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(FlintPaneCloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(FlintPaneClose) },
	);
}
