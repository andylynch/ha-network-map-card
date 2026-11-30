# Network map card

A Home Assistant Lovelace card that draws a live map of your network: the LAN
behind your router, the hubs on it, and the Zigbee and Thread networks they
bridge to. Boxes that sit in more than one network get a dashed ring.

## What it reads

| Layer | Source |
| --- | --- |
| IP | Any sensor whose attributes list connected `devices` (e.g. Linksys Velop), a DHCP `leases` sensor, and extender `clients` sensors (e.g. [ha-tplink-re200](https://github.com/andylynch/ha-tplink-re200)). Device names come from the HA device registry, matched by MAC. |
| Hubs | Registry devices that other devices connect through (`via_device`), e.g. an IKEA TRÅDFRI gateway or a HomeKit bridge, placed on the LAN by MAC, config entry IP, or hostname. |
| Zigbee | Zigbee2MQTT over MQTT (`<base>/bridge/devices`). Drawn as a star until you press **Scan Zigbee**, which asks Zigbee2MQTT for its network map and draws real parents and LQI. The scan loads the mesh for a while, so it only runs on demand; the result is kept in the browser. ZHA devices show as a star. |
| Thread | `thread/list_datasets` and `thread/discover_routers` for networks and border routers; Matter devices via `matter/node_diagnostics`. Only names, channels and IDs are read; Thread network keys and TLVs are never requested. |

Each layer fails soft: anything unavailable is noted in the footer.

Extenders that do MAC NAT (the router sees proxy MACs) are folded back into
the extender, so each client appears once, under the box it is really on.

Needs an admin user (the card uses admin-only WebSocket commands).

## Install

1. `npm run build`, then copy `dist/network-map-card.js` to `/config/www/`.
2. Settings → Dashboards → ⋮ → Resources → add `/local/network-map-card.js?v=1` as a JavaScript module.
3. Add the card:

```yaml
type: custom:network-map-card
title: Network
height: 760
```

Works best in a panel view.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `title` | `Network` | Card title |
| `height` | `520` | Map height in px |
| `layers` | `[ip, hubs, zigbee, thread]` | Layers shown at start (`stale` shows leases with no live device, and Zigbee devices HA lists but Zigbee2MQTT no longer has) |
| `ha_mac` / `ha_ip` | auto | Place the HA host if its DHCP hostname isn't `homeassistant` |
| `router_sensors` | auto | Limit which connected-devices sensors count as routers |
| `leases_sensor` | auto | The DHCP leases sensor to use |
| `z2m_base_topic` | `zigbee2mqtt` | Zigbee2MQTT base topic |
| `storage_key` | `default` | Separate saved layouts for several cards |

Drag nodes to move them (positions are saved in the browser), scroll to zoom,
click for details. **Reset** forgets dragged positions.

## Develop

```bash
npm test        # node --test, no dependencies
npm run build   # writes dist/network-map-card.js
```

`dev/preview.html` runs the card against a fake `hass` built from
`tests/fixtures/synthetic-hass.json` (serve the repo root over HTTP).
Put private snapshots in `fixtures-local/` (git-ignored); `dev/make-local-fixture.mjs`
turns them into `fixtures-local/hass.json`, which `tests/local.test.mjs` uses when present.

## Licence

MIT.
