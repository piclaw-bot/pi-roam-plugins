import {
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	obj,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { BROWSE_MAX_PAGE, BROWSE_PAGE_SIZE } from "./contract.ts";
import { giteaPlugin } from "./plugin.ts";

export const PRIVATE_READ_TTL = 10 * 60_000;
export const PRIVATE_REVIEW_TTL = 60_000;
export const PRIVATE_REPO_LIMIT = 8;
export const PrivateOperation = union([lit("metadata"), lit("list"), lit("inspect")]);
export type PrivateOperation = Static<typeof PrivateOperation>;
const Name = str({ min: 3, max: 201 });
const Id = int({ min: 1 });
const Opaque = str({ min: 36, max: 36 });
const Ops = arr(PrivateOperation, { min: 1, max: 3 });
const Refused = obj({ ok: lit(false) });
export const privateReadRefused = { ok: false } as const;
export const PrivateMetadataInput = obj({ repo: Name });
export const PrivateListInput = obj({
	repo: Name,
	kind: union([lit("all"), lit("issues"), lit("pulls")]),
	state: union([lit("all"), lit("open"), lit("closed")]),
	page: int({ min: 1, max: BROWSE_MAX_PAGE }),
});
export const PrivateInspectInput = obj({ repo: Name, number: Id, pr: bool() });
export type PrivateListInput = Static<typeof PrivateListInput>;
export type PrivateInspectInput = Static<typeof PrivateInspectInput>;
const itemFields = {
	number: Id,
	pr: bool(),
	title: str({ max: 280 }),
	updated: int(),
	state: opt(union([lit("open"), lit("closed"), lit("merged"), lit("draft")])),
	comments: opt(int({ min: 0 })),
};
const Metadata = obj({
	name: Name,
	visibility: union([lit("private"), lit("internal"), lit("public"), lit("unknown")]),
	archived: bool(),
	description: str({ max: 1000 }),
	defaultBranch: opt(str({ max: 1024 })),
	openIssues: opt(int({ min: 0 })),
});
const Page = obj({
	items: arr(obj(itemFields), { max: BROWSE_PAGE_SIZE }),
	page: int({ min: 1, max: BROWSE_MAX_PAGE }),
	hasNext: bool(),
	total: opt(int({ min: 0 })),
});
const Inspection = obj({ ...itemFields, description: str({ max: 4000 }) });
export type PrivateMetadata = Static<typeof Metadata>;
export type PrivatePage = Static<typeof Page>;
export type PrivateInspection = Static<typeof Inspection>;
export const MetadataReply = union([Refused, obj({ ok: lit(true), value: Metadata })]);
export const ListReply = union([Refused, obj({ ok: lit(true), value: Page })]);
export const InspectReply = union([Refused, obj({ ok: lit(true), value: Inspection })]);
export const PrivateReads = giteaPlugin.remote("private-reads", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		metadata: method(PrivateMetadataInput, MetadataReply),
		list: method(PrivateListInput, ListReply),
		inspect: method(PrivateInspectInput, InspectReply),
	},
});

const scopeFields = {
	origin: str({ max: 300 }),
	account: str({ max: 100 }),
	accountId: Id,
	generation: int({ min: 0 }),
	repos: arr(obj({ name: Name, id: Id }), { min: 1, max: PRIVATE_REPO_LIMIT }),
	operations: Ops,
	expires: Id,
};
const Active = obj(scopeFields);
const Review = obj({ ...scopeFields, review: Opaque });
export type PrivateReadGrant = Static<typeof Active>;
export type PrivateReadReview = Static<typeof Review>;
export const PrivateReadOwners = giteaPlugin.remote("private-read-owners", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { grant: union([nul(), Active]) },
	methods: {
		prepare: method(
			obj({ repos: arr(Name, { min: 1, max: PRIVATE_REPO_LIMIT }), operations: Ops }),
			union([nul(), Review]),
		),
		activate: method(obj({ review: Opaque }), bool()),
		cancel: method(obj({ review: Opaque }), bool()),
		revoke: method(obj({}), bool()),
	},
});
