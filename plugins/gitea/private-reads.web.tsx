import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ConfirmSheet,
	ErrorLine,
	type Held,
	RowList,
	RowNote,
	useAction,
	useHeld,
	useMessages,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useId, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { commentCloseKey } from "./comments.web.tsx";
import { GiteaPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import {
	PRIVATE_REPO_LIMIT,
	type PrivateOperation,
	type PrivateReadGrant,
	PrivateReadOwners,
	type PrivateReadReview,
} from "./private-reads-contract.ts";
import styles from "./tracker.module.css";

const read = ["grant"] as const;
const info = ["info"] as const;
const operations = ["metadata", "list", "inspect"] as const;
const labels = { metadata: "privateMetadata", list: "privateList", inspect: "privateInspect" } as const;
const time = (expiry: number) =>
	new Date(expiry).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function PrivateReadPane({ session, repos }: { session: SessionId; repos: readonly string[] }) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(false);
	// Keep the admitted controls mounted once opened: collapsing a section or
	// switching scheme must not drop an in-progress confirmation.
	const [visited, setVisited] = useState(false);
	const id = useId();
	return (
		<section className={styles.group} aria-label={t("privateReads")}>
			<div className={styles.actions}>
				<Button
					hierarchy="secondary"
					aria-expanded={open}
					aria-controls={id}
					onClick={() => {
						setVisited(true);
						setOpen(!open);
					}}
				>
					{t("privateReads")}
				</Button>
			</div>
			<div id={id} hidden={!open}>
				{visited && <HeldGrant session={session} repos={repos} />}
			</div>
		</section>
	);
}

function HeldGrant({ session, repos }: { session: SessionId; repos: readonly string[] }) {
	const { t } = useMessages(messages);
	const hold = useHeld(PrivateReadOwners, { session }, read);
	if (hold.kind === "loading") return <LoadingStatus label={t("loading")} />;
	if (hold.kind !== "ready") return <RowNote>{t("privateReadUnavailable")}</RowNote>;
	return <GrantControls session={session} client={hold.held.plain} grant={hold.held.data.grant} repos={repos} />;
}

function GrantControls({
	session,
	client,
	grant,
	repos,
}: {
	session: SessionId;
	client: Held<typeof PrivateReadOwners, typeof read>["plain"];
	grant: PrivateReadGrant | null;
	repos: readonly string[];
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [chosen, setChosen] = useState<string[]>([]);
	const [ops, setOps] = useState<PrivateOperation[]>(["metadata"]);
	const [review, setReview] = useState<PrivateReadReview>();
	const submitting = useRef(false);
	usePaneCloseProtection(GiteaPane.part, commentCloseKey, Boolean(review));
	return (
		<div className={styles.form}>
			<RowNote>{t("privateReadNote")}</RowNote>
			<ErrorLine text={action.error} />
			{grant ? (
				<>
					<RowNote>{t("privateReadActive")}</RowNote>
					<ScopeSummary session={session} scope={grant} expires />
					<div className={styles.actions}>
						<Button
							hierarchy="secondary"
							pending={action.pending}
							onClick={() =>
								void action.run(async (ctx) => {
									if (!(await client.revoke({}, ctx))) throw new Error(t("privateReadUnavailable"));
								})
							}
						>
							{t("privateRevoke")}
						</Button>
					</div>
				</>
			) : (
				<>
					<RowNote>{t("privateReadOff")}</RowNote>
					{repos.length ? (
						<>
							<RowList>
								{repos.map((repo) => (
									<CheckRow
										key={repo}
										label={repo}
										checked={chosen.includes(repo)}
										disabled={
											action.pending ||
											Boolean(review) ||
											(!chosen.includes(repo) && chosen.length >= PRIVATE_REPO_LIMIT)
										}
										onChange={(yes) =>
											setChosen((current) =>
												yes ? [...current, repo] : current.filter((value) => value !== repo),
											)
										}
									/>
								))}
							</RowList>
							<RowList>
								{operations.map((operation) => (
									<CheckRow
										key={operation}
										label={t(labels[operation])}
										checked={ops.includes(operation)}
										disabled={
											action.pending || Boolean(review) || (operation === "inspect" && !ops.includes("list"))
										}
										onChange={(yes) =>
											setOps((current) =>
												yes
													? [...current, operation]
													: current.filter(
															(value) =>
																value !== operation && (operation !== "list" || value !== "inspect"),
														),
											)
										}
									/>
								))}
							</RowList>
							<div className={styles.actions}>
								<Button
									aria-haspopup="dialog"
									disabled={!chosen.length || !ops.length || Boolean(review)}
									pending={action.pending}
									onClick={() =>
										void action.run(async (ctx) => {
											const found = await client.prepare({ repos: chosen, operations: ops }, ctx);
											if (!found) throw new Error(t("privateReadUnavailable"));
											submitting.current = false;
											setReview(found);
										})
									}
								>
									{t("privateReview")}
								</Button>
							</div>
						</>
					) : (
						<RowNote>{t("emptyTracked")}</RowNote>
					)}
				</>
			)}
			{review && (
				<ConfirmSheet
					title={t("privateReview")}
					text={t("privateReadConsequence")}
					act={t("privateGrant")}
					danger={false}
					onConfirm={async (ctx) => {
						if (submitting.current) throw new Error(t("privateReadUnavailable"));
						submitting.current = true;
						if (!(await client.activate({ review: review.review }, ctx)))
							throw new Error(t("privateReadUnavailable"));
					}}
					onClose={() => {
						setReview(undefined);
						if (!submitting.current)
							void action.run(async (ctx) => {
								await client.cancel({ review: review.review }, ctx);
							});
					}}
				>
					<ScopeSummary session={session} scope={review} expires={false} />
				</ConfirmSheet>
			)}
		</div>
	);
}

function ScopeSummary({ session, scope, expires }: { session: SessionId; scope: PrivateReadGrant; expires: boolean }) {
	const { t } = useMessages(messages);
	const hold = useWorkspace(session, info);
	const space = hold.kind === "ready" ? hold.held.data.info : undefined;
	return (
		<dl className={styles.summary}>
			<dt>{t("privateSession")}</dt>
			<dd>{space?.present ? t("privateSessionName", space.name, session) : session}</dd>
			<dt>{t("origin")}</dt>
			<dd>{scope.origin}</dd>
			<dt>{t("account")}</dt>
			<dd>{t("privateAccount", scope.account, scope.accountId)}</dd>
			<dt>{t("privateGeneration")}</dt>
			<dd>{scope.generation}</dd>
			<dt>{t("repository")}</dt>
			<dd>{scope.repos.map(({ name, id }) => t("privateRepo", name, id)).join("\n")}</dd>
			<dt>{t("privateOperations")}</dt>
			<dd>{scope.operations.map((op) => t(labels[op])).join("\n")}</dd>
			<dt>{t("commentExpires")}</dt>
			<dd>{expires ? time(scope.expires) : t("privateGrantDuration")}</dd>
		</dl>
	);
}
