import { Button, Stack } from "@earendil-works/elanor-react";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Access,
	ErrorLine,
	RowList,
	RowNote,
	useAction,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import { type ClusterKind, type GuestMachineSelection, type GuestReadiness, messages } from "./contract.ts";

type Review = { refresh: number } & (
	| { kind: "pending" }
	| { kind: "done"; value: GuestReadiness }
	| { kind: "failed"; error: string }
);

export function GuestReadinessReview({
	access,
	busy,
	guest,
	refresh,
	sourceRevision,
}: {
	access: Access<typeof ClusterKind.contract, "edit">;
	busy: boolean;
	guest: GuestMachineSelection;
	refresh: number;
	sourceRevision: string | null;
}) {
	const { t } = useMessages(messages);
	const action = useAction(access);
	const [result, setResult] = useState<Review>();
	const current = result?.refresh === refresh ? result : undefined;
	const pending = current?.kind === "pending";
	const review = current?.kind === "done" ? current.value : undefined;
	const request = useRef<{ refresh: number; controller: AbortController } | null>(null);
	useLayoutEffect(
		() => () => {
			const previous = request.current;
			if (previous?.refresh !== refresh) return;
			request.current = null;
			previous.controller.abort();
		},
		[refresh],
	);

	return (
		<Stack gap="small" data-proxmox-guest-readiness="">
			<RowNote>{t("guestReadinessLead")}</RowNote>
			<RowNote>{t("guestReadinessRoute")}</RowNote>
			<div>
				<Button
					density="compact"
					hierarchy="secondary"
					disabled={busy || pending}
					focusableWhenDisabled
					pending={pending}
					onClick={() => {
						if (busy || request.current) return;
						const controller = new AbortController();
						request.current = { refresh, controller };
						setResult({ refresh, kind: "pending" });
						// A cancelled call might settle after a new review starts.
						void action
							.overlap((ctx) =>
								access.reviewGuestReadiness({ guest, sourceRevision }, withAbortSignal(controller.signal, ctx)),
							)
							.then((checked) => {
								if (controller.signal.aborted) return;
								request.current = null;
								setResult({ refresh, ...checked });
							});
					}}
				>
					{t("guestReadinessReview")}
				</Button>
			</div>
			<ErrorLine text={current?.kind === "failed" ? current.error : undefined} />
			<RowNote>
				<output>{review && t("guestReadinessVerified")}</output>
			</RowNote>
			{review && (
				<RowList>
					<ValueRow label={t("guestReadinessCluster")} value={review.clusterName || review.cluster} />
					<ValueRow label={t("guestReadinessClusterThing")} value={review.cluster} />
					<ValueRow label={t("guestReadinessGuest")} value={review.guest.name} />
					<ValueRow
						label={t("guestReadinessType")}
						value={t(review.guest.type === "qemu" ? "guestReadinessQemu" : "guestReadinessLxc")}
					/>
					<ValueRow label={t("guestReadinessNode")} value={review.guest.node} />
					<ValueRow label={t("guestReadinessVmid")} value={String(review.guest.vmid)} />
					<ValueRow label={t("guestReadinessUid")} value={review.uid} />
					<ValueRow label={t("guestReadinessRegistration")} value={String(review.registration)} />
				</RowList>
			)}
		</Stack>
	);
}
