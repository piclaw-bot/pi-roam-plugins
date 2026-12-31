// Hardware meter parsers, sampler honesty (unavailable sensors), and demand-driven polling.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	DemandMeters,
	type HardwareIo,
	HardwareSampler,
	parseMeminfo,
	parseNetDev,
	parsePressure,
	parseProcStat,
} from "../hardware.ts";

it("parses /proc/stat, meminfo, pressure, and net/dev fixtures", () => {
	const stat = parseProcStat(
		"cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0 0 0\n",
	);
	assert.deepEqual(stat, { idle: 800, total: 1000, cores: 2 });
	assert.equal(parseProcStat("intr 123\n"), null);

	assert.deepEqual(parseMeminfo("MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n"), {
		totalBytes: 16384000 * 1024,
		availableBytes: 8192000 * 1024,
	});
	assert.equal(parseMeminfo("Buffers: 1 kB\n"), null);

	assert.deepEqual(
		parsePressure(
			"some avg10=1.25 avg60=0.50 avg300=0.10 total=123\nfull avg10=0.25 avg60=0.00 avg300=0.00 total=45\n",
		),
		{
			someAvg10: 1.25,
			fullAvg10: 0.25,
		},
	);
	assert.equal(parsePressure(""), null);

	const net = parseNetDev(
		[
			"Inter-|   Receive                                                |  Transmit",
			" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
			"    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0",
			"  eth0: 5000 10 0 0 0 0 0 0 3000 10 0 0 0 0 0 0",
		].join("\n"),
	);
	assert.deepEqual(net, [{ name: "eth0", rxBytes: 5000, txBytes: 3000 }]);
});

function linuxIo(files: Record<string, string>, dirs: Record<string, string[]> = {}): HardwareIo {
	return {
		platform: "linux",
		mounts: ["/"],
		readText: async (path) => files[path] ?? null,
		listDir: async (path) => dirs[path] ?? [],
		statfs: async () => ({ totalBytes: 100 * 1024 ** 3, freeBytes: 40 * 1024 ** 3 }),
		cpuTimes: () => null,
		memory: () => ({ totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3 }),
		load1: () => 0.5,
	};
}

it("samples Linux meters with rates on the second reading and labels missing sensors", async () => {
	let tick = 0;
	const io = linuxIo(
		{
			"/proc/stat": "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n",
			"/proc/meminfo": "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n",
			"/proc/pressure/cpu":
				"some avg10=2.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
			"/proc/pressure/memory":
				"some avg10=0.50 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.10 avg60=0.00 avg300=0.00 total=0\n",
			"/proc/pressure/io":
				"some avg10=3.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=1.00 avg60=0.00 avg300=0.00 total=0\n",
			"/proc/net/dev": "  eth0: 5000 10 0 0 0 0 0 0 3000 10 0 0 0 0 0 0\n",
			"/sys/class/thermal/thermal_zone0/type": "cpu_thermal\n",
			"/sys/class/thermal/thermal_zone0/temp": "55000\n",
			"/sys/class/drm/card0/device/gpu_busy_percent": "25\n",
			"/sys/class/drm/card0/device/mem_info_vram_used": "1073741824\n",
			"/sys/class/drm/card0/device/mem_info_vram_total": "4294967296\n",
		},
		{ "/sys/class/thermal": ["thermal_zone0"], "/sys/class/drm": ["card0", "card0-HDMI-A-1"] },
	);
	const sampler = new HardwareSampler(io, () => 1_700_000_000_000 + tick++ * 2000);
	const first = await sampler.sample();
	assert.equal(first.cpuPercent, null, "first sample has no rate yet");
	assert.equal(first.network[0]?.rxBytesPerSec, null);
	assert.equal(first.machineLabel, "This device");
	assert.equal(first.memory.percent, 50);
	assert.equal(first.disks[0]?.percent, 60);
	assert.equal(first.pressure?.io?.someAvg10, 3);
	assert.deepEqual(first.temperatures, [{ label: "cpu_thermal", celsius: 55 }]);
	assert.deepEqual(first.accelerators, [{ label: "GPU card0", kind: "gpu", percent: 25, memoryPercent: 25 }]);
	assert.deepEqual(first.unavailable, []);

	// Second reading: CPU busy half the interval, network counters advance.
	(io as { readText: HardwareIo["readText"] }).readText = async (path) =>
		({
			"/proc/stat": "cpu  300 0 300 1400 0 0 0 0 0 0\ncpu0 300 0 300 1400 0 0 0 0 0 0\n",
			"/proc/net/dev": "  eth0: 9000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0\n",
		})[path] ?? linuxIo({}).readText(path);
	const second = await sampler.sample();
	assert.equal(second.cpuPercent, 40);
	assert.equal(second.network[0]?.rxBytesPerSec, 2000);
	assert.equal(second.network[0]?.txBytesPerSec, 1000);
});

it("labels unavailable sensors on non-Linux hosts instead of fabricating values", async () => {
	const io: HardwareIo = {
		platform: "darwin",
		mounts: ["/"],
		readText: async () => null,
		listDir: async () => [],
		statfs: async () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 100 * 1024 ** 3 }),
		cpuTimes: () => ({ idle: 800, total: 1000, cores: 8 }),
		memory: () => ({ totalBytes: 32 * 1024 ** 3, freeBytes: 8 * 1024 ** 3 }),
		load1: () => 1.25,
	};
	const snapshot = await new HardwareSampler(io, () => 1_700_000_000_000).sample();
	assert.equal(snapshot.pressure, null);
	assert.deepEqual(snapshot.network, []);
	assert.deepEqual(snapshot.temperatures, []);
	assert.deepEqual(snapshot.accelerators, []);
	assert.deepEqual(snapshot.unavailable, ["pressure", "network", "temperature", "accelerator"]);
	assert.equal(snapshot.memory.percent, 75);
	assert.equal(snapshot.cpuCores, 8);
});

it("polls only while a viewer is subscribed and bounds history", async () => {
	let now = 1_700_000_000_000;
	const sampler = new HardwareSampler(linuxIo({ "/proc/stat": "cpu  100 0 100 800 0 0 0 0 0 0\n" }), () => now);
	const timers: { fn: () => void; ms: number; unref?: () => void }[] = [];
	const cleared: unknown[] = [];
	const meters = new DemandMeters(sampler, {
		setIntervalFn: (fn, ms) => {
			const handle: { fn: () => void; ms: number; unref?: () => void } = { fn, ms };
			timers.push(handle);
			return handle;
		},
		clearIntervalFn: (handle) => {
			cleared.push(handle);
		},
	});

	assert.equal(meters.polling, false);
	assert.equal(sampler.sampleCount, 0, "zero idle polling before any viewer");

	const seen: number[] = [];
	const unsubscribe = meters.subscribe((snapshot) => seen.push(snapshot.history.length));
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(meters.polling, true);
	assert.equal(timers[0]?.ms, 2000);
	assert.equal(sampler.sampleCount, 1, "immediate sample on first viewer");

	// Drive the interval manually; history must cap at 60.
	for (let i = 0; i < 70; i++) {
		now += 2000;
		timers[0]!.fn();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	assert.equal(meters.latest?.history.length, 60);

	const second = meters.subscribe(() => {});
	assert.equal(timers.length, 1, "second viewer shares the one poller");
	second();
	assert.equal(meters.polling, true, "still polling for the remaining viewer");

	unsubscribe();
	assert.equal(meters.polling, false);
	assert.equal(cleared.length, 1);
	const countAtStop = sampler.sampleCount;
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(sampler.sampleCount, countAtStop, "no sampling after the last viewer leaves");
	assert.ok(seen.length > 0);
});

it("reports null network rates on counter reset/wrap and recovers on the next reading", async () => {
	let tick = 0;
	const counters = [
		"  eth0: 9000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0\n",
		// Interface reset / counter wrap: counters go backwards.
		"  eth0: 100 10 0 0 0 0 0 0 50 10 0 0 0 0 0 0\n",
		"  eth0: 2100 10 0 0 0 0 0 0 1050 10 0 0 0 0 0 0\n",
	];
	let read = 0;
	const io = linuxIo({});
	(io as { readText: HardwareIo["readText"] }).readText = async (path) =>
		path === "/proc/net/dev" ? counters[Math.min(read++, counters.length - 1)]! : null;
	const sampler = new HardwareSampler(io, () => 1_700_000_000_000 + tick++ * 2000);
	await sampler.sample();
	const reset = await sampler.sample();
	assert.equal(reset.network[0]?.rxBytesPerSec, null, "no fabricated rate across a counter reset");
	assert.equal(reset.network[0]?.txBytesPerSec, null);
	const recovered = await sampler.sample();
	assert.equal(recovered.network[0]?.rxBytesPerSec, 1000);
	assert.equal(recovered.network[0]?.txBytesPerSec, 500);
});

it("labels network unavailable when /proc/net/dev cannot be read", async () => {
	const snapshot = await new HardwareSampler(linuxIo({}), () => 1_700_000_000_000).sample();
	assert.deepEqual(snapshot.network, []);
	assert.ok(snapshot.unavailable.includes("network"));
});
