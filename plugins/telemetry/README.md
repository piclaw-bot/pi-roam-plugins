# Telemetry

Watch this device's CPU, memory, disk, pressure, network, temperature, and accelerator meters in the **Hardware** pane, and compare token use across Pi Roam installations in the **Usage** pane. Hardware readings stay in the pane — sampled only while it is open, never exported. Telemetry also sends usage metrics to Graphite or VictoriaMetrics and queries that server for the combined figures.

[![Weekly token usage for three Pi Roam instances, with a combined total and a chart for each instance on the same scale.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/telemetry-tokens.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/telemetry-tokens.png)

## Watch hardware meters

In a session, choose **+ → Hardware**. Only the Pi owner can view the meters. Sampling runs every 2 seconds only while at least one viewer holds the pane open; closing it stops sampling completely, with no idle polling. CPU, memory, and primary-interface network receive/transmit rates (the interface carrying the default route, or the busiest non-loopback interface when no default route can be read) show sparklines over the last two minutes in a compact grid (two charts per row when the pane is wide enough), disks, accelerators, and Linux `/proc/pressure` stall averages show capacity bars, and thermal-zone temperatures appear where the hardware exposes them. Sensors a host cannot provide — common in containers and VMs — are listed as unavailable rather than estimated. Connected machines are not metered yet; the pane covers **This device**.

## Connect a metrics server

Enable [Usage (`rcarmo.usage`)](../usage/) first. Use a trusted network or tunnel: Carbon TCP and HTTP queries send data in clear text without authentication.

Only a Pi owner can change these settings. On each Pi that should send metrics:

1. Open **Your preferences → Telemetry** or run **Open Telemetry settings…** from `Cmd+K` / `Ctrl+K`.
2. Enter the **Graphite / VictoriaMetrics host** as a hostname or IP address, without a scheme or path. **Carbon TCP port** defaults to `2003` and **Query HTTP port** to `8086`.
3. Set **Metric prefix** (default `piroam`) and give each Pi a distinct **Instance name**. Choose an export interval from 1 to 60 minutes (default 15).
4. Select **Test connection** to check both ports and identify the query service. The test leaves settings unchanged.
5. Turn on **Export token usage** and select **Save settings**. Export is off by default. Telemetry skips usage recorded before you enabled it.

## Compare instances

In a session, choose **+ → Usage**. **This instance** reads the local ledger. **All instances** queries the saved host for 7 or 30 days of compatible metrics. The charts use the same scale and model colours for each instance. To query other installations without sending local metrics, save a host and leave export off.

Signed-in readers can see the aggregate results. **All instances** can include other metric prefixes on the same server. Only connect to an endpoint whose results you can share with those readers.

## Check delivery and clear the queue

In **Your preferences → Telemetry**, check **Delivery status** for pending series, queued and dropped batches, and the last delivery time. Agents can read the configuration and delivery status with `rcarmo__telemetry__status` in Code Mode.

Before changing the host, Carbon port, prefix or instance name, empty the queue. **Flush now** sends pending metrics to the saved destination. Check the queue again after a large backlog. Pi Roam marks a batch as delivered when the TCP write succeeds. Verify that the figures appear in the remote charts.

To delete unsent metrics, select **Discard pending exports** and confirm the deletion. This leaves the local Usage ledger intact.

## What leaves this Pi

Usage sends counter increases since the last reading to Telemetry through `UsageExporters`. Telemetry groups these figures by provider and model and sends Carbon plaintext metrics under `<prefix>.<instance>.usage.<provider>.<model>`. Prompt text and individual cache re-bill events stay out of the export.

The local SQLite database `telemetry/usage.sqlite` uses write-ahead logging (WAL) and `INCREMENTAL` auto-vacuum. It keeps deduplication records and queued batches for up to 30 days. If queued payloads exceed 10 MiB, it drops the oldest batches first.

Pi Roam queries VictoriaMetrics at `/api/v1/export` or Graphite at `/render?format=json`. Use the final endpoint: Telemetry refuses redirects and stops reading query responses above 16 MiB.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Usage["`**Usage ledger**
Local readings`"]
  Usage --> Local["`**Usage pane**
This instance`"]
  Usage --> Spool["`**Export queue**
New usage by model`"]
  Spool --> Backend["`**Metrics server**
Graphite or VictoriaMetrics`"]
  Backend --> All["`**Usage pane**
All instances`"]
```

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.telemetry
```
