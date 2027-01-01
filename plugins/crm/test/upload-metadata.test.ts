import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { CrmStore, sha256 } from "../crm-store.ts";
import { parseMessage } from "../mail-import.ts";
import { importUploads, reindex } from "../operations.ts";
import { CrmDatabase } from "../sqlite.ts";
import type { UploadBatch } from "../upload-batch.ts";
import { normalizeUploadMetadata, type UploadMetadata } from "../upload-metadata.ts";

const OWN = "owner@example.net";
const MIME = Buffer.from(
	`From: Real Sender <sender@example.org>\r\nTo: ${OWN}\r\nCc: other@example.org\r\nSubject: Actual subject\r\nDate: Tue, 15 Dec 2026 14:30:00 +0000\r\nMessage-ID: <synthetic@example.org>\r\n\r\nActual body.\r\n`,
);
const NOTE = Buffer.from("Projet: Réunion de synthèse\nContact de référence: prose-only@example.org\n");
const PLAIN = Buffer.from("Deuxième note. Il reste du café.\r\n");
const FILES = ["1234abcd-note.txt", "5678abcd-no-extension", "9012abcd-message.eml"];

function batch(...entries: [Buffer, UploadMetadata?][]): UploadBatch {
	return {
		files: entries.map(([bytes, metadata], i) => ({
			name: FILES[i]!,
			size: bytes.byteLength,
			...(metadata && { metadata }),
		})),
		data: Buffer.concat(entries.map(([bytes]) => bytes)),
	};
}

function open(t: TestContext, path = ":memory:") {
	const store = new CrmStore(path);
	t.after(() => store.close());
	return store;
}

function rows(store: CrmStore) {
	return store.db
		.query<
			{
				from: string | null;
				name: string | null;
				to: string | null;
				direction: string | null;
				id: string | null;
				thread: string | null;
				subject: string | null;
				date: string | null;
				body: string | null;
				hash: string;
				metadata: string | null;
				bulk: number;
			},
			[]
		>(
			`SELECT addr_from AS "from", from_name AS name, addr_to AS "to", direction, message_id AS id, thread_id AS thread,
		subject, sent_at AS date, body_text AS body, raw_sha256 AS hash, upload_metadata AS metadata, is_bulk AS bulk FROM messages ORDER BY messages.id`,
		)
		.all();
}

it("merges evidence only into missing mail fields, preserving parsed identities, recipients and names", async (t) => {
	const store = open(t);
	store.addIdentity(OWN);
	const partial = Buffer.from(
		"From: actual@example.org\r\nTo: actual-recipient@example.org\r\nCc: copy@example.org\r\n\r\nPartial headers.\r\n",
	);
	const matching = Buffer.from("From: match@example.org\r\n\r\nNo display name or recipient.\r\n");
	const result = await importUploads(
		store,
		batch(
			[
				MIME,
				{
					from: "fake@example.org",
					fromName: "Conflicting Name",
					to: ["override@example.org"],
					subject: "Override",
					sentAt: "2027-01-01T10:00:00Z",
				},
			],
			[
				partial,
				{
					from: "different@example.org",
					fromName: "Wrong name",
					to: [OWN],
					subject: "Missing subject",
					sentAt: "2026-03-01T01:15:00+02:00",
				},
			],
			[matching, { from: " MATCH@example.org ", fromName: " Matched Name ", to: [OWN] }],
		),
	);
	assert.equal(result.total.imported, 3);
	const [full, incomplete, named] = rows(store);
	assert.deepEqual(
		[full!.from, full!.name, full!.to, full!.subject, full!.date, full!.metadata],
		[
			"sender@example.org",
			"Real Sender",
			`${OWN}, other@example.org`,
			"Actual subject",
			"2026-12-15T14:30:00.000Z",
			null,
		],
	);
	assert.deepEqual(
		[
			incomplete!.from,
			incomplete!.name,
			incomplete!.to,
			incomplete!.direction,
			incomplete!.subject,
			incomplete!.date,
		],
		[
			"actual@example.org",
			null,
			"actual-recipient@example.org, copy@example.org",
			null,
			"Missing subject",
			"2026-02-28T23:15:00.000Z",
		],
	);
	assert.deepEqual(JSON.parse(incomplete!.metadata!), {
		subject: "Missing subject",
		sentAt: "2026-02-28T23:15:00.000Z",
	});
	assert.deepEqual(
		[named!.from, named!.name, named!.to, named!.direction],
		["match@example.org", "Matched Name", OWN, "in"],
	);
	assert.deepEqual(JSON.parse(named!.metadata!), {
		fromName: { address: "match@example.org", name: "Matched Name" },
		to: [OWN],
	});
	for (const address of ["fake@example.org", "override@example.org", "different@example.org", OWN]) {
		assert.equal(store.contactByAddress(address), null);
	}
	assert.ok(store.contactByAddress("copy@example.org"));
	assert.equal(
		store.db.query<{ name: string }, [string]>("SELECT name FROM contacts WHERE email = ?").get("match@example.org")
			?.name,
		"Matched Name",
	);
	assert.equal((await reindex(store)).reindexed, 3);
	assert.deepEqual(rows(store), [full, incomplete, named]);
});

it("stores and reindexes headerless Unicode text without fabricating envelope fields or extracting prose addresses", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "crm-generic-metadata-"));
	let reopened: CrmStore | undefined;
	t.after(() => {
		reopened?.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const path = join(dir, "crm.sqlite");
	const store = new CrmStore(path);
	let metadata: string;
	try {
		store.addIdentity(OWN);
		const result = await importUploads(
			store,
			batch(
				[
					NOTE,
					{
						from: " No-Reply@Example.org ",
						fromName: " Équipe synthetic ",
						to: [OWN],
						subject: " Case notes ",
						sentAt: "2024-02-29T04:30:00-03:00",
					},
				],
				[PLAIN],
			),
		);
		assert.equal(result.total.imported, 2);
		const [withFields, without] = rows(store);
		metadata = withFields!.metadata!;
		assert.deepEqual(
			[
				withFields!.name,
				withFields!.from,
				withFields!.to,
				withFields!.subject,
				withFields!.direction,
				withFields!.bulk,
			],
			["Équipe synthetic", "no-reply@example.org", OWN, "Case notes", "in", 1],
		);
		assert.deepEqual(
			[
				without!.from,
				without!.to,
				without!.id,
				without!.thread,
				without!.subject,
				without!.date,
				without!.direction,
				without!.metadata,
			],
			Array(8).fill(null),
		);
		assert.equal(withFields!.id, null);
		assert.equal(withFields!.thread, null);
		assert.equal(withFields!.hash, sha256(NOTE));
		assert.equal(without!.hash, sha256(PLAIN));
		assert.ok(store.contactByAddress("no-reply@example.org"));
		assert.equal(store.contactByAddress("prose-only@example.org"), null);
		assert.equal(store.contactByAddress(OWN), null);
	} finally {
		store.close();
	}
	const archive = new CrmStore(path);
	reopened = archive;
	const assertText = () => {
		assert.equal(archive.search({ query: "Projet: Réunion", includeBulk: true }).length, 1);
		assert.equal(archive.search({ query: "reste du café" }).length, 1);
		assert.deepEqual(archive.getRaw(1), new Uint8Array(NOTE));
		assert.deepEqual(archive.getRaw(2), new Uint8Array(PLAIN));
	};
	assertText();
	archive.addIdentity("no-reply@example.org");
	assert.equal((await reindex(archive)).reindexed, 2);
	assertText();
	assert.equal(rows(archive)[0]!.direction, "out");
	assert.equal(rows(archive)[0]!.metadata, metadata);
	// Corrupted source metadata must not replace the old derived index or be silently discarded.
	archive.db.exec(`UPDATE messages SET upload_metadata = '{"sentAt":"2026-02-30T00:00:00Z"}' WHERE id = 1`);
	const corrupt = rows(archive)[0];
	assert.equal((await reindex(archive)).reindexed, 1);
	assert.deepEqual(rows(archive)[0], corrupt);
	assertText();
});

it("keeps a malformed upload and its supplied fields without inventing body or message IDs", async (t) => {
	const store = open(t);
	store.addIdentity(OWN);
	const nested = Buffer.from(
		`${Array.from(
			{ length: 270 },
			(_, index) => `Content-Type: multipart/mixed; boundary=layer${index}\r\n\r\n--layer${index}\r\n`,
		).join("")}\r\nFixture`,
	);
	await assert.rejects(parseMessage(nested), /nesting depth/);
	assert.equal(
		(await importUploads(store, batch([nested, { from: "valid@example.org", to: [OWN], subject: "Fallback only" }])))
			.total.imported,
		1,
	);
	const original = rows(store)[0]!;
	assert.deepEqual(
		[original.body, original.id, original.thread, original.subject, original.direction],
		[null, null, null, "Fallback only", "in"],
	);
	assert.deepEqual(store.getRaw(1), new Uint8Array(nested));
	assert.equal((await reindex(store)).reindexed, 0);
	assert.deepEqual(rows(store)[0], original);
});

it("keeps first-import metadata across raw-hash and Message-ID duplicates, and retries a cancelled batch", async (t) => {
	const store = open(t);
	store.addIdentity(OWN);
	const cancel = new AbortController();
	const originalPut = store.putRaw.bind(store);
	store.putRaw = (...args) => {
		const result = originalPut(...args);
		cancel.abort();
		return result;
	};
	const first = { from: "first@example.org", subject: "Original supplement" };
	await assert.rejects(importUploads(store, batch([NOTE, first], [MIME]), cancel.signal), { name: "AbortError" });
	store.putRaw = originalPut;
	assert.equal(rows(store).length, 1);
	const before = rows(store)[0];
	assert.deepEqual(
		(await importUploads(store, batch([NOTE, { from: "never-added@example.org", subject: "Retry" }], [MIME]))).total,
		{ seen: 2, imported: 1, duplicates: 1, failed: 0 },
	);
	const replacement = Buffer.from(MIME.toString().replace("sender@example.org", "different@example.org"));
	assert.equal(
		(await importUploads(store, batch([replacement, { from: "never-added@example.org" }]))).total.duplicates,
		1,
	);
	assert.deepEqual(rows(store)[0], before);
	assert.deepEqual(store.getRaw(2), new Uint8Array(MIME));
	assert.equal(store.contactByAddress("never-added@example.org"), null);
	assert.equal(store.contactByAddress("different@example.org"), null);
});

it("does not reindex a replacement of the same raw bytes with different metadata", async (t) => {
	const store = open(t);
	store.addIdentity(OWN);
	await importUploads(store, batch([NOTE, { subject: "Before replacement" }]));
	const count = await store.reindex(async (_raw, metadata) => {
		assert.equal(metadata?.subject, "Before replacement");
		assert.ok(store.dropMessage(1));
		assert.equal((await importUploads(store, batch([NOTE, { subject: "After replacement" }]))).total.imported, 1);
		return { subject: metadata?.subject };
	});
	assert.equal(count, 0);
	assert.equal(rows(store)[0]?.subject, "After replacement");
	assert.deepEqual(store.getRaw(1), new Uint8Array(NOTE));
});

it("rejects unsafe supplemental values even when parser fields could replace them", () => {
	for (const from of [
		"A <a@b.c>",
		"a@@b.c",
		"a b@b.c",
		"a@b..c",
		"a..b@b.c",
		"a@-b.c",
		"a@x_.c",
		"a@b.c;b@x.c",
		"a@b.c,b@x.c",
		"a@b.c\r\n",
		`${"a".repeat(65)}@b.c`,
		"α@b.c",
	]) {
		assert.throws(() => normalizeUploadMetadata({ from }, 1), {
			message: "CRM upload file 2, from: use a bare mailbox address.",
		});
	}
	for (const sentAt of [
		"2027-02-29T00:00:00Z",
		"2026-04-31T00:00:00Z",
		"2026-12-15T24:00:00Z",
		"2026-12-15T12:00:60Z",
		"2026-12-15T12:00:00+24:00",
		"2026-12-15T12:00:00+03:60",
		"2026-12-15T12:00:00",
		"2026-12-15",
		"2026-12-15T12:00:00Z\n",
	]) {
		assert.throws(() => normalizeUploadMetadata({ sentAt }, 0), /file 1, sentAt/);
	}
	for (const subject of ["", "  ", "Private text\rBcc: other@example.org", "a\u2028b", "a\u2029b", "unpaired\ud800"]) {
		assert.throws(() => normalizeUploadMetadata({ subject }, 0), /file 1, subject/);
	}
	assert.throws(() => normalizeUploadMetadata({ from: "a@b.c", fromName: "bad\u007f" }, 0), /fromName/);
	assert.throws(() => normalizeUploadMetadata({ fromName: "No address" }, 0), /fromName/);
	assert.throws(() => normalizeUploadMetadata({ to: ["A@b.c", " a@b.c "] }, 0), /distinct recipient/);
	assert.throws(() => normalizeUploadMetadata({}, 0), /supply at least one/);
});

it("migrates a populated V1 archive, reindexes it and leaves legacy repairs to V0", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "crm-version-fixture-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sql = readFileSync(new URL("./fixtures/archive-v1.sql", import.meta.url), "utf8");
	for (const version of [0, 1, 3]) {
		const path = join(dir, `v${version}.sqlite`);
		const before = new CrmDatabase(path);
		try {
			before.exec(sql);
			before.exec(`PRAGMA user_version = ${version}; INSERT INTO identities (address) VALUES ('owner@example.net');
				INSERT INTO pipelines (kind,title,stage,closed_at,meta) VALUES ('review','Original','pitched','2026-12-15','{"outcome":"declined"}');`);
			before
				.prepare(
					"INSERT INTO messages (message_id,raw_sha256,raw_gz,raw_bytes,source_file,subject) VALUES (?,?,?,?,?,?)",
				)
				.run("synthetic@example.org", sha256(MIME), gzipSync(MIME), MIME.byteLength, "original.eml", "Stale index");
			if (version === 0)
				before.exec("ALTER TABLE messages DROP COLUMN from_name; ALTER TABLE contacts DROP COLUMN kind;");
			assert.ok(
				!before
					.query<{ name: string }, []>("PRAGMA table_info(messages)")
					.all()
					.some(({ name }) => name === "upload_metadata"),
			);
		} finally {
			before.close();
		}
		if (version === 3) {
			assert.throws(() => new CrmStore(path), /newer version/);
			continue;
		}
		for (let openCount = 0; openCount < 2; openCount++) {
			const store = new CrmStore(path);
			try {
				assert.equal(store.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version, 2);
				assert.equal(
					store.db.query<{ stage: string }, []>("SELECT stage FROM pipelines").get()!.stage,
					version === 0 ? "declined" : "pitched",
				);
				assert.equal((await reindex(store)).reindexed, 1);
				const row = rows(store)[0]!;
				assert.deepEqual(
					[row.subject, row.direction, row.hash, row.metadata],
					["Actual subject", "in", sha256(MIME), null],
				);
				assert.deepEqual(store.getRaw(1), new Uint8Array(MIME));
			} finally {
				store.close();
			}
		}
	}
});
