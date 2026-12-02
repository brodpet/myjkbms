import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import mqtt from 'mqtt'
import './App.css'

const BROKER = 'wss://mqtt.automationph.si/mqtt'
const USERNAME = 'dashboard'
const PASSWORD = 'brodpet18'
const STALE_SECONDS = 120
const CELLS_PER_PACK = 16
const TOTAL_BATTERY_CAPACITY_AH = 314
const NOMINAL_BATTERY_VOLTAGE = 51.2
const WEATHER_LATITUDE = 12.0
const WEATHER_LONGITUDE = 123.98333
const WEATHER_LOCATION = 'Cataingan, Masbate'
const WEATHER_REFRESH_MS = 5 * 60 * 1000
const INVERTER_SENSOR_PREFIX = 'jk-bms/sensor/inverter_'
// Retained JSON from the energy recorder on the Oracle VM (BRODPETCODE\energy-recorder)
const ENERGY_HISTORY_TOPIC = 'jk-bms/history/energy'
// One retained message per local day: 5-minute average power, e.g. jk-bms/history/power/2026-11-02
const POWER_HISTORY_PREFIX = 'jk-bms/history/power/'
const PACKS = ['LiFePO4-48V']
const PACK_LABELS: Record<string, string> = {
  'LiFePO4-48V': 'LiFePO4 48V',
}
const SENSOR_PACKS: Record<string, string> = {
  lifepo4_48v: 'LiFePO4-48V',
}
const SENSOR_FIELDS: Record<string, keyof Omit<PackData, 'cells' | 'updatedAt'>> = {
  soc: 'soc',
  total_voltage: 'voltage',
  current: 'current',
  power: 'power',
  temperature_1: 'temp1',
  temperature_2: 'temp2',
  mosfet_temperature: 'mosfet_temp',
  capacity_remaining: 'capacity',
  charging_cycles: 'cycles',
  min_cell_voltage: 'min_cell',
  max_cell_voltage: 'max_cell',
  delta_cell_voltage: 'delta_cell',
}

interface PackData {
  soc: number
  voltage: number
  current: number
  power: number
  temp1: number
  temp2: number
  mosfet_temp: number
  capacity: number
  cycles: number
  min_cell: number
  max_cell: number
  delta_cell: number
  cells: number[]
  updatedAt: number
}

type PackMap = Record<string, PackData>

// Published by the same ESP32 (wattseek_ble component) as jk-bms/sensor/inverter_<field>/state.
// Battery power/current are + while charging, like the BMS.
type InverterField =
  | 'pv_power' | 'pv1_voltage' | 'pv1_current' | 'pv1_power' | 'pv2_voltage' | 'pv2_current' | 'pv2_power'
  | 'battery_power' | 'battery_voltage' | 'battery_current' | 'battery_soc'
  | 'load_power' | 'load_voltage' | 'load_frequency'
  | 'pv_energy_today' | 'pv_energy_total' | 'load_energy_today' | 'load_energy_total'

type InverterData = Partial<Record<InverterField, number>> & { updatedAt: number }

interface EnergyDay {
  pv: number
  load: number
  // Cumulative kWh at the end of each local hour, null before recording started
  hours: { pv: (number | null)[]; load: (number | null)[] }
  // Highest live PV power of the day and its local time (HH:MM)
  pvPeak?: { w: number; at: string }
}

// Average W per 5-minute slot (288 per day); battery is BMS power, + while charging
interface PowerDay {
  pv: (number | null)[]
  load: (number | null)[]
  battery: (number | null)[]
}

interface EnergyHistory {
  updatedAt: string
  counters: Partial<Record<'pvMonth' | 'pvYear' | 'pvTotal' | 'loadMonth' | 'loadYear' | 'loadTotal', number>>
  days: Record<string, EnergyDay>
}

interface WeatherData {
  temperature: number
  apparentTemperature: number
  humidity: number
  windSpeed: number
  weatherCode: number
  cloudCover: number
  isDay: boolean
  uvIndex: number | null
  sunrise: string | null
  sunset: string | null
  fetchedAt: number
}
function emptyPack(): PackData {
  return {
    soc: 0,
    voltage: 0,
    current: 0,
    power: 0,
    temp1: 0,
    temp2: 0,
    mosfet_temp: 0,
    capacity: 0,
    cycles: 0,
    min_cell: 0,
    max_cell: 0,
    delta_cell: 0,
    cells: Array(CELLS_PER_PACK).fill(0),
    updatedAt: Date.now(),
  }
}

function average(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
}

function buildAggregatePack(packs: PackData[]): PackData | undefined {
  if (!packs.length) return undefined

  const cells = Array.from({ length: CELLS_PER_PACK }, (_, index) => {
    const liveCells = packs.map(pack => pack.cells[index]).filter(value => value > 0)
    return average(liveCells)
  })
  const liveCells = cells.filter(value => value > 0)
  const minCell = liveCells.length ? Math.min(...liveCells) : 0
  const maxCell = liveCells.length ? Math.max(...liveCells) : 0

  return {
    soc: Math.round(average(packs.map(pack => pack.soc))),
    voltage: average(packs.map(pack => pack.voltage)),
    current: packs.reduce((sum, pack) => sum + pack.current, 0),
    power: packs.reduce((sum, pack) => sum + pack.power, 0),
    temp1: average(packs.map(pack => pack.temp1)),
    temp2: average(packs.map(pack => pack.temp2)),
    mosfet_temp: average(packs.map(pack => pack.mosfet_temp)),
    capacity: packs.reduce((sum, pack) => sum + pack.capacity, 0),
    cycles: Math.round(average(packs.map(pack => pack.cycles))),
    min_cell: minCell,
    max_cell: maxCell,
    delta_cell: maxCell - minCell,
    cells,
    updatedAt: Math.min(...packs.map(pack => pack.updatedAt)),
  }
}

function parseSensorTopic(topic: string): { pack: string; field: string; cell?: number } | null {
  if (!topic.startsWith('jk-bms/sensor/') || !topic.endsWith('/state')) return null

  const entity = topic.slice('jk-bms/sensor/'.length, -'/state'.length)
  for (const [slug, pack] of Object.entries(SENSOR_PACKS)) {
    if (!entity.startsWith(`${slug}_`)) continue

    const sensor = entity.slice(slug.length + 1)
    const cell = sensor.match(/^cell_(\d+)$/)
    if (cell) return { pack, field: 'cell', cell: Number(cell[1]) - 1 }

    return { pack, field: sensor }
  }

  return null
}

function formatNumber(value: number | null | undefined, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(value)) return '--'
  return value.toFixed(digits)
}

function getAge(data: PackData | undefined, now: number) {
  return data ? Math.max(0, Math.floor((now - data.updatedAt) / 1000)) : null
}

function isStale(data: PackData | undefined, now: number) {
  const age = getAge(data, now)
  return age !== null && age > STALE_SECONDS
}

function getPackHealth(data: PackData | undefined, now: number) {
  if (!data) return { label: 'Waiting', tone: 'muted' }
  if (isStale(data, now)) return { label: 'Stale', tone: 'danger' }
  if (data.soc < 20) return { label: 'Low SOC', tone: 'danger' }
  if (data.mosfet_temp > 60 || data.delta_cell > 0.05) return { label: 'Check', tone: 'warning' }
  return { label: 'Balanced', tone: 'good' }
}

function formatTime(value: number) {
  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(value)
}

function formatWeatherTime(value: string | null) {
  if (!value) return '--'

  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(value))
}

function getWeatherLabel(code: number) {
  if (code === 0) return 'Clear sky'
  if ([1, 2].includes(code)) return 'Partly cloudy'
  if (code === 3) return 'Overcast'
  if ([45, 48].includes(code)) return 'Foggy'
  if ([51, 53, 55, 56, 57].includes(code)) return 'Drizzle'
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return 'Rain'
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'Snow'
  if ([95, 96, 99].includes(code)) return 'Thunderstorm'
  return 'Weather update'
}

function getWeatherIcon(code: number, isDay: boolean) {
  if ([61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(code)) return 'rain'
  if ([45, 48].includes(code)) return 'fog'
  if (code === 0) return isDay ? 'sun' : 'moon'
  return 'cloud'
}

function getChargingWindow(weather: WeatherData | null) {
  if (!weather) return 'Waiting for local weather'
  if (!weather.isDay) return 'Night window'
  if (weather.weatherCode >= 61 && weather.weatherCode <= 99) return 'Rain may reduce charging'
  if (weather.cloudCover >= 75) return 'Cloud cover may reduce charging'
  if ((weather.uvIndex ?? 0) >= 6) return 'Strong charging window'
  return 'Good charging window'
}

function formatDuration(hours: number | null) {
  if (hours === null || !Number.isFinite(hours) || hours < 0) return '--'
  if (hours < 1) return `${Math.round(hours * 60)}m`

  const wholeHours = Math.floor(hours)
  const minutes = Math.round((hours - wholeHours) * 60)
  if (wholeHours >= 24) {
    const days = Math.floor(wholeHours / 24)
    const remainingHours = wholeHours % 24
    return `${days}d ${remainingHours}h`
  }

  return minutes ? `${wholeHours}h ${minutes}m` : `${wholeHours}h`
}

function StatusPill({ label, tone = 'muted' }: { label: string; tone?: string }) {
  return <span className={`status-pill ${tone}`}>{label}</span>
}

function MetricTile({ label, value, helper, tone }: { label: string; value: string; helper?: string; tone?: string }) {
  return (
    <div className={`metric-tile ${tone ?? ''}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      {helper && <small>{helper}</small>}
    </div>
  )
}

function SocDial({ value, label }: { value: number; label: string }) {
  const safeValue = Math.max(0, Math.min(100, value || 0))
  const tone = safeValue >= 60 ? 'good' : safeValue >= 30 ? 'warning' : 'danger'
  const style = { '--soc': `${safeValue * 3.6}deg` } as CSSProperties
  return (
    <div className={`soc-dial ${tone}`} style={style} role="img" aria-label={`${label} ${formatNumber(value)} percent`}>
      <div>
        <strong>{formatNumber(value)}<small>%</small></strong>
      </div>
    </div>
  )
}

function DashboardLogo() {
  return (
    <div className="dashboard-logo" aria-label="BRODPET SOLAR">
      <span className="sun-mark" />
      <span>BRODPET <strong>SOLAR</strong></span>
    </div>
  )
}

type View = 'battery' | 'inverter'

function viewFromHash(): View {
  return window.location.hash === '#inverter' ? 'inverter' : 'battery'
}

function HeaderBar({ status, tone, now, view }: {
  status: string
  tone: string
  now: number
  view: View
}) {
  return (
    <header className="topbar">
      <div className="title-cluster">
        <DashboardLogo />
        <i />
        <h1>{view === 'inverter' ? 'Inverter Command Deck' : 'JK BMS Command Deck'}</h1>
      </div>
      <div className="top-actions">
        <nav className="segmented" aria-label="Dashboard views">
          <a className={view === 'battery' ? 'active' : ''} aria-current={view === 'battery' ? 'page' : undefined} href="#battery">Battery</a>
          <a className={view === 'inverter' ? 'active' : ''} aria-current={view === 'inverter' ? 'page' : undefined} href="#inverter">Inverter</a>
        </nav>
        <StatusPill label={status} tone={tone} />
        <span className="clock-readout">{formatTime(now)}</span>
      </div>
    </header>
  )
}

function BatteryEstimate({ totalPower, remainingAh }: { totalPower: number; remainingAh: number }) {
  const activePower = Math.abs(totalPower) > 50
  const missingData = !activePower || remainingAh <= 0
  const remainingWh = remainingAh * NOMINAL_BATTERY_VOLTAGE
  const fullWh = TOTAL_BATTERY_CAPACITY_AH * NOMINAL_BATTERY_VOLTAGE
  const reserveWh = TOTAL_BATTERY_CAPACITY_AH * 0.2 * NOMINAL_BATTERY_VOLTAGE
  const chargeWh = Math.max(0, fullWh - remainingWh)
  const isCharging = totalPower > 50
  const estimate = missingData ? null : isCharging ? chargeWh / totalPower : Math.max(0, remainingWh - reserveWh) / Math.abs(totalPower)

  return (
    <div className="estimate">
      <span>{isCharging ? 'Full in' : totalPower < -50 ? 'Reserve (20%) in' : 'Estimate'}</span>
      <strong>{formatDuration(estimate)}</strong>
      <small>{missingData ? 'Waiting for live power' : 'At the current rate'}</small>
    </div>
  )
}

function getBatteryState(totalPower: number) {
  if (totalPower > 50) return { label: 'Charging', tone: 'good' }
  if (totalPower < -50) return { label: 'Discharging', tone: 'warning' }
  return { label: 'Idle', tone: 'muted' }
}

const signed = (value: number, digits = 0) => `${value > 0 ? '+' : ''}${formatNumber(value, digits)}`

function WeatherCard({ weather, status }: { weather: WeatherData | null; status: string }) {
  const weatherIcon = weather ? getWeatherIcon(weather.weatherCode, weather.isDay) : 'cloud'

  const windowTone = !weather || !weather.isDay ? 'muted' : weather.weatherCode >= 61 || weather.cloudCover >= 75 ? 'warning' : 'good'

  return (
    <section className="card weather-card" aria-label={`${WEATHER_LOCATION} weather`}>
      <div className="card-head">
        <span className="eyebrow">{WEATHER_LOCATION}</span>
        <span className="muted">{weather ? `Updated ${formatWeatherTime(new Date(weather.fetchedAt).toISOString())}` : status}</span>
      </div>
      <div className="weather-main">
        <span className={`weather-icon ${weatherIcon}`} aria-hidden="true" />
        <div>
          <strong>{weather ? formatNumber(weather.temperature) : '--'}<small>°C</small></strong>
          <span>{weather ? `${getWeatherLabel(weather.weatherCode)} · feels ${formatNumber(weather.apparentTemperature)}°C` : status}</span>
        </div>
      </div>
      <StatusPill label={getChargingWindow(weather)} tone={windowTone} />
      <dl className="weather-facts">
        <div><dt>Humidity</dt><dd>{weather ? `${formatNumber(weather.humidity)}%` : '--'}</dd></div>
        <div><dt>Wind</dt><dd>{weather ? `${formatNumber(weather.windSpeed)} km/h` : '--'}</dd></div>
        <div><dt>UV max</dt><dd>{weather?.uvIndex !== null && weather?.uvIndex !== undefined ? formatNumber(weather.uvIndex, 1) : '--'}</dd></div>
        <div><dt>Sun</dt><dd>{formatWeatherTime(weather?.sunrise ?? null)}–{formatWeatherTime(weather?.sunset ?? null)}</dd></div>
      </dl>
    </section>
  )
}

function BatteryDeck({ averageVoltage, totalSoc, totalCurrent, totalPower, remainingAh, weather, weatherStatus }: {
  averageVoltage: number | null
  totalSoc: number | null
  totalCurrent: number
  totalPower: number
  remainingAh: number
  weather: WeatherData | null
  weatherStatus: string
}) {
  const state = getBatteryState(totalPower)

  return (
    <section className="overview" aria-label="Battery bank status">
      <div className="card battery-hero">
        <SocDial value={totalSoc ?? Number.NaN} label="SOC" />
        <div className="battery-hero-body">
          <div className="card-head">
            <span className="eyebrow">Battery bank</span>
            <StatusPill label={state.label} tone={state.tone} />
          </div>
          <strong className="hero-power">{signed(totalPower)}<small>W</small></strong>
          <dl className="hero-readings">
            <div><dt>Voltage</dt><dd>{averageVoltage !== null ? `${formatNumber(averageVoltage, 2)} V` : '--'}</dd></div>
            <div><dt>Current</dt><dd>{averageVoltage !== null ? `${signed(totalCurrent, 1)} A` : '--'}</dd></div>
            <div><dt>Remaining</dt><dd>{formatNumber(remainingAh, 1)} / {TOTAL_BATTERY_CAPACITY_AH} Ah</dd></div>
          </dl>
          <BatteryEstimate totalPower={totalPower} remainingAh={remainingAh} />
        </div>
      </div>
      <WeatherCard weather={weather} status={weatherStatus} />
    </section>
  )
}

function CellMap({ cells }: { cells: number[] }) {
  const visibleCells = cells.slice(0, CELLS_PER_PACK)
  const liveCells = visibleCells.filter(value => value > 0)
  const min = liveCells.length ? Math.min(...liveCells) : null
  const max = liveCells.length ? Math.max(...liveCells) : null

  return (
    <div className="cell-map">
      {visibleCells.map((value, index) => {
        const hasValue = value > 0
        const isMin = hasValue && min !== max && value === min
        const isMax = hasValue && min !== max && value === max

        return (
          <div className={`cell ${isMin ? 'min' : ''} ${isMax ? 'max' : ''} ${hasValue ? '' : 'empty'}`} key={index}>
            <span>C{index + 1}</span>
            <strong>{hasValue ? value.toFixed(3) : '--'}</strong>
          </div>
        )
      })}
    </div>
  )
}

function PackSelector({ selectedView, onSelect }: { selectedView: string; onSelect: (name: string) => void }) {
  return (
    <nav className="pack-tabs" aria-label="Battery packs">
      <button className={selectedView === 'all' ? 'active' : ''} onClick={() => onSelect('all')}>All</button>
      {PACKS.map(name => (
        <button className={selectedView === name ? 'active' : ''} key={name} onClick={() => onSelect(name)}>
          {PACK_LABELS[name]}
        </button>
      ))}
    </nav>
  )
}

function PackPanel({ name, data, now, selectedView, onSelect }: {
  name: string
  data: PackData | undefined
  now: number
  selectedView: string
  onSelect: (name: string) => void
}) {
  const health = getPackHealth(data, now)
  const age = getAge(data, now)
  const cells = data?.cells ?? Array(CELLS_PER_PACK).fill(0)
  const liveCells = cells.filter(value => value > 0)
  const avgCell = liveCells.length ? liveCells.reduce((sum, value) => sum + value, 0) / liveCells.length : null

  return (
    <section className="card pack-panel">
      <div className="panel-header">
        <div>
          <span className="eyebrow">{CELLS_PER_PACK}-cell voltage map{age !== null ? ` · ${age}s ago` : ''}</span>
          <h2>{name === 'all' ? 'Battery pack' : PACK_LABELS[name] ?? name}</h2>
        </div>
        <div className="panel-actions">
          <StatusPill label={health.label} tone={health.tone} />
          {PACKS.length > 1 && <PackSelector selectedView={selectedView} onSelect={onSelect} />}
        </div>
      </div>

      {data ? (
        <div className="pack-body">
          <div>
            <CellMap cells={cells} />
            <div className="legend">
              <span><i className="legend-min" />Lowest cell</span>
              <span><i className="legend-max" />Highest cell</span>
            </div>
          </div>
          <dl className="pack-stats">
            <div><dt>Average cell</dt><dd>{avgCell !== null ? `${formatNumber(avgCell, 3)} V` : '--'}</dd></div>
            <div className={data.delta_cell > 0.05 ? 'warning' : ''}><dt>Cell delta</dt><dd>{formatNumber(data.delta_cell * 1000)} mV</dd></div>
            <div><dt>Lowest / highest</dt><dd>{formatNumber(data.min_cell, 3)} / {formatNumber(data.max_cell, 3)} V</dd></div>
            <div className={data.mosfet_temp > 60 ? 'warning' : ''}><dt>MOSFET</dt><dd>{formatNumber(data.mosfet_temp, 1)} °C</dd></div>
            <div><dt>Pack sensors</dt><dd>{formatNumber(data.temp1, 1)} / {formatNumber(data.temp2, 1)} °C</dd></div>
            <div><dt>Charge cycles</dt><dd>{formatNumber(data.cycles)}</dd></div>
          </dl>
        </div>
      ) : (
        <div className="empty-panel">
          <strong>Waiting for {name === 'all' ? 'battery pack data' : PACK_LABELS[name] ?? name}</strong>
          <span>No MQTT sensor values have arrived for this pack yet.</span>
        </div>
      )}
    </section>
  )
}

function AlertsPanel({ packs, now }: { packs: PackMap; now: number }) {
  const alerts = PACKS.flatMap(name => {
    const data = packs[name]
    const label = PACK_LABELS[name] ?? name
    if (!data) return [`${label} is waiting for data`]
    if (isStale(data, now)) return [`${label} data is stale`]

    const packAlerts = []
    if (data.soc < 20) packAlerts.push(`${label} SOC is below 20%`)
    if (data.delta_cell > 0.05) packAlerts.push(`${label} cell delta is high`)
    if (data.mosfet_temp > 60) packAlerts.push(`${label} MOSFET temperature is high`)
    return packAlerts
  })

  return (
    <aside className="card alerts-panel">
      <div className="panel-header">
        <div>
          <span className="eyebrow">Watchlist</span>
          <h2>Alerts</h2>
        </div>
        <StatusPill label={alerts.length ? `${alerts.length} active` : 'Clear'} tone={alerts.length ? 'warning' : 'good'} />
      </div>

      {alerts.length ? (
        <ul className="alert-list">
          {alerts.map(alert => <li key={alert}>{alert}</li>)}
        </ul>
      ) : (
        <div className="quiet-state">
          <strong>No active faults</strong>
          <span>The battery is inside the dashboard thresholds.</span>
        </div>
      )}
    </aside>
  )
}

function InverterPanel({ data, now }: { data: InverterData | null; now: number }) {
  const age = data ? Math.max(0, Math.floor((now - data.updatedAt) / 1000)) : null
  const stale = age !== null && age > STALE_SECONDS
  const status = !data ? { label: 'Waiting', tone: 'muted' } : stale ? { label: 'Stale', tone: 'danger' } : { label: 'Live', tone: 'good' }
  const batteryPower = data?.battery_power ?? null
  const batteryState = batteryPower === null ? 'Waiting' : batteryPower > 50 ? 'Charging' : batteryPower < -50 ? 'Discharging' : 'Idle'

  return (
    <section className="card inverter-panel" aria-label="Inverter">
      <div className="panel-header">
        <div>
          <span className="eyebrow">ECG Solax 12kW · via ESP32 Bluetooth</span>
          <h2>Inverter</h2>
        </div>
        <div className="inverter-status">
          <span>{age !== null ? `Last ${age}s ago` : 'No reading yet'}</span>
          <StatusPill label={status.label} tone={status.tone} />
        </div>
      </div>

      {data ? (
        <div className="inverter-grid">
          <MetricTile
            label="Solar PV"
            value={`${formatNumber(data.pv_power)} W`}
            helper={`PV1 ${formatNumber(data.pv1_power)} W · PV2 ${formatNumber(data.pv2_power)} W`}
            tone="pv"
          />
          <MetricTile
            label="House load"
            value={`${formatNumber(data.load_power)} W`}
            helper={`${formatNumber(data.load_voltage, 0)} V · ${formatNumber(data.load_frequency, 1)} Hz`}
            tone="load"
          />
          <MetricTile
            label="Battery (inverter side)"
            value={`${batteryPower !== null ? signed(batteryPower) : '--'} W`}
            helper={`${batteryState} · ${formatNumber(data.battery_voltage, 1)} V`}
            tone="battery"
          />
          <MetricTile label="PV today" value={`${formatNumber(data.pv_energy_today, 2)} kWh`} helper="Inverter counter" tone="pv" />
          <MetricTile label="Load today" value={`${formatNumber(data.load_energy_today, 2)} kWh`} helper="Inverter counter" tone="load" />
          <MetricTile label="Grid" value="Off-grid" helper="Nothing bought or sold" />
        </div>
      ) : (
        <div className="empty-panel">
          <strong>Waiting for inverter data</strong>
          <span>No inverter values have arrived from the ESP32 yet.</span>
        </div>
      )}
    </section>
  )
}

// Direction of energy on a flow line, relative to the inverter (lines are drawn device -> inverter)
function flowDirection(kind: 'pv' | 'battery' | 'load', watts: number | undefined) {
  if (watts === undefined || Math.abs(watts) < 10) return ''
  if (kind === 'pv') return 'in'
  if (kind === 'load') return 'out'
  return watts > 0 ? 'out' : 'in'
}

type EnergyPeriod = 'day' | 'month' | 'year' | 'total'
type EnergySeries = { labels: string[]; pv: (number | null)[]; load: (number | null)[]; totals: { pv: number; load: number } | null }

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function sumDays(history: EnergyHistory, prefix: string) {
  const days = Object.entries(history.days).filter(([key]) => key.startsWith(prefix))
  return days.length
    ? { pv: days.reduce((sum, [, day]) => sum + day.pv, 0), load: days.reduce((sum, [, day]) => sum + day.load, 0) }
    : null
}

// Month/year/total add up the recorded days only (from 2026-10-24), not the inverter's own counters,
// which also hold installation and factory-test energy
function energySeries(history: EnergyHistory | null, period: EnergyPeriod, date: string): EnergySeries {
  const empty = { pv: [], load: [], totals: null }
  if (period === 'day') {
    const day = history?.days[date]
    return {
      labels: Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`),
      pv: day?.hours.pv ?? [],
      load: day?.hours.load ?? [],
      totals: day ? { pv: day.pv, load: day.load } : null,
    }
  }
  if (!history) return { labels: [], ...empty }

  if (period === 'month') {
    const [year, month] = date.split('-').map(Number)
    const daysInMonth = new Date(year, month, 0).getDate()
    const keys = Array.from({ length: daysInMonth }, (_, i) => `${date.slice(0, 7)}-${String(i + 1).padStart(2, '0')}`)
    return {
      labels: keys.map(key => key.slice(8)),
      pv: keys.map(key => history.days[key]?.pv ?? null),
      load: keys.map(key => history.days[key]?.load ?? null),
      totals: sumDays(history, date.slice(0, 7)),
    }
  }
  if (period === 'year') {
    const months = MONTH_NAMES.map((_, i) => `${date.slice(0, 4)}-${String(i + 1).padStart(2, '0')}`)
    return {
      labels: MONTH_NAMES,
      pv: months.map(month => sumDays(history, month)?.pv ?? null),
      load: months.map(month => sumDays(history, month)?.load ?? null),
      totals: sumDays(history, date.slice(0, 4)),
    }
  }
  const years = [...new Set(Object.keys(history.days).map(key => key.slice(0, 4)))].sort()
  return {
    labels: years,
    pv: years.map(year => sumDays(history, year)?.pv ?? null),
    load: years.map(year => sumDays(history, year)?.load ?? null),
    totals: sumDays(history, ''),
  }
}

// Round axis step: 1, 2 or 5 times a power of ten
function niceStep(raw: number) {
  const power = 10 ** Math.floor(Math.log10(raw))
  const scaled = raw / power
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * power
}

// kWh produced/used during slot `index` of a cumulative day series (counters reset at midnight)
function hourDelta(values: (number | null)[], index: number) {
  const value = values[index]
  if (value === null || value === undefined) return null
  if (index === 0) return value
  const previous = values[index - 1]
  return previous === null || previous === undefined ? null : Math.max(0, value - previous)
}

type ChartLine = { className: string; values: (number | null)[]; rightAxis?: boolean }

const liveValues = (lines: ChartLine[]) =>
  lines.flatMap(line => line.values.filter((value): value is number => value !== null))

function EnergyChart({ labels, lines, tooltip, minValue = 0, rightAxisLabel }: {
  labels: string[]
  lines: ChartLine[]
  tooltip: (index: number) => { title: string; rows: { className: string; text: string }[] } | null
  // The axis always reaches down to at least this value, even before any data goes that low
  minValue?: number
  // Formats the right-hand axis used by lines with rightAxis (a different unit, e.g. pesos); it shares the
  // left axis's gridlines and starts at zero
  rightAxisLabel?: (value: number) => string
}) {
  const [selected, setSelected] = useState<number | null>(null)
  const [wrapRef, measured] = useElementWidth<HTMLDivElement>()
  const width = Math.max(300, measured)
  const height = width < 640 ? 240 : 300
  const left = 44
  const right = rightAxisLabel ? 56 : 14
  const top = 16
  const bottom = 32
  const values = liveValues(lines.filter(line => !line.rightAxis))
  const max = Math.max(1, ...values)
  const min = Math.min(minValue, ...values)
  const step = niceStep((max - min) / 5)
  const upper = Math.ceil(max / step) * step
  const lower = Math.floor(min / step) * step
  const gridCount = Math.round((upper - lower) / step)
  const rightStep = niceStep(Math.max(1, ...liveValues(lines.filter(line => line.rightAxis))) / gridCount)
  const rightUpper = rightStep * gridCount
  const x = (index: number) => left + (labels.length <= 1 ? (width - left - right) / 2 : (index * (width - left - right)) / (labels.length - 1))
  const y = (value: number) => top + ((upper - value) / (upper - lower)) * (height - top - bottom)
  const yRight = (value: number) => top + (1 - value / rightUpper) * (height - top - bottom)
  const rawEvery = Math.ceil(labels.length / Math.max(3, Math.floor((width - left - right) / 72)))
  // Clock labels step in whole hours: 5-minute slots in multiples of 12, hourly labels in 1/2/3/6
  const clockSteps = labels.length === 288 ? [12, 24, 36, 72] : labels.length === 24 ? [1, 2, 3, 6] : null
  const labelEvery = clockSteps?.find(step => step >= rawEvery) ?? rawEvery
  const showLastLabel = (labels.length - 1) % labelEvery > labelEvery / 2
  const column = labels.length > 1 ? (width - left - right) / (labels.length - 1) : width - left - right
  const tip = selected !== null && selected < labels.length ? tooltip(selected) : null
  const tipWidth = Math.min(290, width - left - right)
  const tipHeight = 30 + (tip?.rows.length ?? 0) * 22
  const tipX = Math.max(left, selected !== null && x(selected) + 14 + tipWidth > width - right ? x(selected) - 14 - tipWidth : x(selected ?? 0) + 14)

  return (
    <div className="chart-wrap" ref={wrapRef}>
    <svg className="energy-chart" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="Energy history chart, hover or tap a point for details" onMouseLeave={() => setSelected(null)}>
      {Array.from({ length: gridCount + 1 }, (_, i) => lower + i * step).map((value, i) => (
        <g key={value}>
          <line className={value === 0 && lower < 0 ? 'chart-zero' : 'chart-grid'} x1={left} x2={width - right} y1={y(value)} y2={y(value)} />
          <text className="chart-axis" x={left - 10} y={y(value) + 4} textAnchor="end">
            {Math.abs(value) >= 1000 ? `${value / 1000}k` : Number(value.toFixed(2))}
          </text>
          {rightAxisLabel && lower === 0 && (
            <text className="chart-axis chart-axis-right" x={width - right + 10} y={y(value) + 4} textAnchor="start">
              {rightAxisLabel(i * rightStep)}
            </text>
          )}
        </g>
      ))}
      {labels.map((label, index) => (index % labelEvery === 0 || (showLastLabel && index === labels.length - 1)) && (
        <text className="chart-axis" key={label} x={x(index)} y={height - 10} textAnchor="middle">{label}</text>
      ))}
      {lines.map(line => {
        const scale = line.rightAxis ? yRight : y
        const points = line.values.map((value, index) => (value === null ? null : [x(index), scale(value)] as const))
        return (
          <g className={line.className} key={line.className}>
            <polyline className="chart-line" points={points.filter(point => point !== null).map(point => point.join(',')).join(' ')} />
            {points.map((point, index) => point && (labels.length <= 31 || index === selected) && (
              <circle className="chart-point" cx={point[0]} cy={point[1]} r={index === selected ? 5 : 3} key={index} />
            ))}
          </g>
        )
      })}
      {selected !== null && <line className="chart-guide" x1={x(selected)} x2={x(selected)} y1={top} y2={height - bottom} />}
      {labels.map((label, index) => (
        <rect
          className="chart-hit"
          key={label}
          x={x(index) - column / 2}
          y={top}
          width={column}
          height={height - top - bottom}
          onMouseEnter={() => setSelected(index)}
          onClick={() => setSelected(index)}
        />
      ))}
      {tip && (
        <g className="chart-tooltip" pointerEvents="none">
          <rect x={tipX} y={top + 4} width={tipWidth} height={tipHeight} rx={8} />
          <text className="chart-tooltip-title" x={tipX + 14} y={top + 26}>{tip.title}</text>
          {tip.rows.map((row, i) => (
            <text className={row.className} key={row.text} x={tipX + 14} y={top + 50 + i * 22}>{row.text}</text>
          ))}
        </g>
      )}
    </svg>
    </div>
  )
}

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(900)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

// Electricity price used for the savings estimate; kept per browser since the site has no write access
const RATE_STORAGE_KEY = 'myjkbms.ratePerKwh'
const DEFAULT_RATE_PER_KWH = 10.5

function readRate() {
  try {
    const stored = Number(localStorage.getItem(RATE_STORAGE_KEY))
    return stored > 0 ? stored : DEFAULT_RATE_PER_KWH
  } catch {
    return DEFAULT_RATE_PER_KWH
  }
}

function formatPeso(value: number | undefined) {
  if (value === undefined || Number.isNaN(value)) return '₱--'
  return `₱${value.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function EnergyPanel({ history }: { history: EnergyHistory | null }) {
  const [period, setPeriod] = useState<EnergyPeriod>('day')
  const [date, setDate] = useState(() => localDateString())
  const [rate, setRate] = useState(readRate)
  const series = energySeries(history, period, date)
  // Savings = house consumption that did not have to be bought (off-grid, so all of it)
  const periodSavings = series.totals ? series.totals.load * rate : undefined
  const lifetimeLoad = history ? sumDays(history, '')?.load : undefined
  const savingsValues = series.load.map(load => (load === null || load === undefined ? null : load * rate))
  // Each tab shows its own savings once: the period's for Day/Month/Year, lifetime for Total
  const savingsLabel = { day: 'Savings this day', month: 'Savings this month', year: 'Savings this year', total: 'Lifetime savings' }[period]
  const savingsAmount = period === 'total' ? (lifetimeLoad !== undefined ? lifetimeLoad * rate : undefined) : periodSavings

  const changeRate = (value: string) => {
    const next = Number(value)
    if (!(next > 0)) return
    setRate(next)
    try {
      localStorage.setItem(RATE_STORAGE_KEY, String(next))
    } catch {
      // Private browsing can block storage; the rate still applies for this visit
    }
  }
  const firstDay = history ? Object.keys(history.days).sort()[0] : undefined

  return (
    <section className="card energy-panel" aria-label="Energy consumption">
      <div className="panel-header">
        <div>
          <span className="eyebrow">History · off-grid, nothing bought or sold</span>
          <h2>Energy</h2>
        </div>
        <div className="panel-actions">
          {period !== 'total' && (
            <label className="date-field">
              <span>Date</span>
              <input type="date" value={date} max={localDateString()} onChange={event => event.target.value && setDate(event.target.value)} />
            </label>
          )}
          <nav className="segmented" aria-label="Energy period">
            {(['day', 'month', 'year', 'total'] as const).map(value => (
              <button className={period === value ? 'active' : ''} aria-pressed={period === value} key={value} onClick={() => setPeriod(value)}>
                {value[0].toUpperCase() + value.slice(1)}
              </button>
            ))}
          </nav>
        </div>
      </div>

      <div className="stat-row">
        <div className="stat pv">
          <span><i />PV generation</span>
          <strong>{formatNumber(series.totals?.pv, 2)}<small>kWh</small></strong>
        </div>
        <div className="stat load">
          <span><i />Load consumption</span>
          <strong>{formatNumber(series.totals?.load, 2)}<small>kWh</small></strong>
        </div>
        <div className="stat savings">
          <span><i />{savingsLabel}</span>
          <strong>{formatPeso(savingsAmount)}</strong>
        </div>
        <label className="stat rate">
          <span>Electricity rate</span>
          <span className="rate-input">
            ₱
            <input
              type="number"
              inputMode="decimal"
              min="0.01"
              step="0.01"
              defaultValue={rate}
              onChange={event => changeRate(event.target.value)}
              aria-label="Electricity rate in pesos per kWh"
            />
            <small>/ kWh</small>
          </span>
        </label>
      </div>

      <EnergyChart
        key={`${period}-${date}`}
        labels={series.labels}
        lines={[
          { className: 'energy-pv', values: series.pv },
          { className: 'energy-load', values: series.load },
          { className: 'energy-savings', values: savingsValues, rightAxis: true },
        ]}
        rightAxisLabel={value => (value >= 1000 ? `₱${value / 1000}k` : `₱${value}`)}
        tooltip={index => {
          const pv = series.pv[index]
          const load = series.load[index]
          if ((pv === null || pv === undefined) && (load === null || load === undefined)) return null
          if (period === 'day') {
            const pvHour = hourDelta(series.pv, index)
            const loadHour = hourDelta(series.load, index)
            const next = String(index + 1).padStart(2, '0')
            return {
              title: `${series.labels[index]} – ${next}:00`,
              rows: [
                { className: 'tooltip-pv', text: `PV ${pvHour === null ? '--' : `+${formatNumber(pvHour, 2)}`} kWh  (day ${formatNumber(pv, 2)})` },
                { className: 'tooltip-load', text: `Load ${loadHour === null ? '--' : `+${formatNumber(loadHour, 2)}`} kWh  (day ${formatNumber(load, 2)})` },
                {
                  className: 'tooltip-savings',
                  text: `Saved ${loadHour === null ? '--' : `+${formatPeso(loadHour * rate)}`}  (day ${formatPeso(savingsValues[index] ?? undefined)})`,
                },
              ],
            }
          }
          const title = period === 'month'
            ? `${MONTH_NAMES[Number(date.slice(5, 7)) - 1]} ${Number(series.labels[index])}, ${date.slice(0, 4)}`
            : period === 'year' ? `${series.labels[index]} ${date.slice(0, 4)}` : series.labels[index]
          return {
            title,
            rows: [
              { className: 'tooltip-pv', text: `PV ${formatNumber(pv, 2)} kWh` },
              { className: 'tooltip-load', text: `Load ${formatNumber(load, 2)} kWh` },
              { className: 'tooltip-savings', text: `Saved ${formatPeso(savingsValues[index] ?? undefined)}` },
            ],
          }
        }}
      />
      <div className="legend">
        <span><i className="energy-pv" />PV generation</span>
        <span><i className="energy-load" />Load consumption</span>
        <span><i className="energy-savings" />Savings (₱, right axis)</span>
      </div>
      <small className="note">
        {history
          ? `Recorded every hour on the server. Month, year, total and savings count from ${firstDay ?? 'today'} onwards.`
          : 'Waiting for energy history from the server.'}
      </small>
    </section>
  )
}

const POWER_SLOT_LABELS = Array.from({ length: 288 }, (_, i) =>
  `${String(Math.floor(i / 12)).padStart(2, '0')}:${String((i % 12) * 5).padStart(2, '0')}`)

function PowerPanel({ days, onShowDate }: { days: Record<string, PowerDay>; onShowDate: (date: string) => void }) {
  const [date, setDate] = useState(() => localDateString())
  const day = days[date]

  useEffect(() => {
    onShowDate(date)
  }, [date, onShowDate])

  const peak = (values: (number | null)[] | undefined, sign = 1) => {
    const live = (values ?? []).filter((value): value is number => value !== null).map(value => value * sign)
    return live.length ? Math.max(0, ...live) : undefined
  }
  const stats: [string, number | undefined, string][] = [
    ['Peak PV', peak(day?.pv), 'pv'],
    ['Peak load', peak(day?.load), 'load'],
    ['Max charge', peak(day?.battery), 'battery'],
    ['Max discharge', peak(day?.battery, -1), 'battery'],
  ]

  return (
    <section className="card energy-panel" aria-label="Power history">
      <div className="panel-header">
        <div>
          <span className="eyebrow">5-minute averages · battery above zero is charging</span>
          <h2>Power</h2>
        </div>
        <div className="panel-actions">
          <label className="date-field">
            <span>Date</span>
            <input type="date" value={date} max={localDateString()} onChange={event => event.target.value && setDate(event.target.value)} />
          </label>
        </div>
      </div>

      <div className="stat-row">
        {stats.map(([label, value, tone]) => (
          <div className={`stat ${tone}`} key={label}>
            <span><i />{label}</span>
            <strong>{formatNumber(value)}<small>W</small></strong>
          </div>
        ))}
      </div>

      <EnergyChart
        key={date}
        labels={POWER_SLOT_LABELS}
        minValue={-1000}
        lines={[
          { className: 'energy-pv', values: day?.pv ?? [] },
          { className: 'energy-load', values: day?.load ?? [] },
          { className: 'power-battery', values: day?.battery ?? [] },
        ]}
        tooltip={index => {
          const [pv, load, battery] = [day?.pv[index], day?.load[index], day?.battery[index]]
          if ([pv, load, battery].every(value => value === null || value === undefined)) return null
          const watts = (value: number | null | undefined) => (value === null || value === undefined ? '--' : `${formatNumber(value)} W`)
          return {
            title: `${POWER_SLOT_LABELS[index]} – ${POWER_SLOT_LABELS[index + 1] ?? '24:00'}`,
            rows: [
              { className: 'tooltip-pv', text: `PV ${watts(pv)}` },
              { className: 'tooltip-load', text: `Load ${watts(load)}` },
              {
                className: 'tooltip-battery',
                text: `Battery ${battery !== null && battery !== undefined && battery > 0 ? '+' : ''}${watts(battery)}${battery ? (battery > 0 ? ' charging' : ' discharging') : ''}`,
              },
            ],
          }
        }}
      />
      <div className="legend">
        <span><i className="energy-pv" />Solar PV</span>
        <span><i className="energy-load" />House load</span>
        <span><i className="power-battery" />Battery (BMS)</span>
      </div>
      <small className="note">
        {day ? 'Averaged every 5 minutes on the server. Tap or hover for exact values.' : 'No power history recorded for this day.'}
      </small>
    </section>
  )
}

function HiddenValue({ value, label }: { value: string; label: string }) {
  const [shown, setShown] = useState(false)
  return (
    <span className="hidden-value">
      <span>{shown ? value : '••••••••'}</span>
      <button type="button" onClick={() => setShown(current => !current)} aria-label={`${shown ? 'Hide' : 'Show'} ${label.toLowerCase()}`}>
        {shown ? 'Hide' : 'Show'}
      </button>
    </span>
  )
}

function InfoCard({ title, tone, wide, rows }: { title: string; tone?: string; wide?: boolean; rows: [string, ReactNode][] }) {
  return (
    <section className={`card info-card ${wide ? 'wide' : ''}`}>
      <h3><i className={`swatch ${tone ?? ''}`} />{title}</h3>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

const FLOW_STATES = {
  pv: { in: 'producing', out: '', '': 'idle' },
  battery: { in: 'discharging', out: 'charging', '': 'idle' },
  load: { in: '', out: '', '': 'idle' },
} as const

function InverterView({ data, bms, history, powerDays, onShowPowerDate, now }: {
  data: InverterData | null
  bms: PackData | undefined
  history: EnergyHistory | null
  powerDays: Record<string, PowerDay>
  onShowPowerDate: (date: string) => void
  now: number
}) {
  const age = data ? Math.max(0, Math.floor((now - data.updatedAt) / 1000)) : null
  const stale = age !== null && age > STALE_SECONDS
  const status = !data ? { label: 'Waiting', tone: 'muted' } : stale ? { label: 'Stale', tone: 'danger' } : { label: 'Live', tone: 'good' }
  const watts = (value: number | undefined) => (value === undefined ? '-- W' : `${Math.round(Math.abs(value))} W`)
  const soc = Math.max(0, Math.min(100, bms?.soc ?? data?.battery_soc ?? 0))
  // The BMS measures the pack itself; the inverter's battery reading is only a fallback
  const batteryWatts = bms?.power ?? data?.battery_power
  const pvPeakToday = history?.days[localDateString()]?.pvPeak
  const nodes = [
    { kind: 'pv' as const, label: 'Solar PV', d: 'M114 80 H262 Q272 80 272 90 V156', watts: data?.pv_power },
    { kind: 'battery' as const, label: 'Battery', d: 'M114 320 H262 Q272 320 272 310 V244', watts: batteryWatts },
    { kind: 'load' as const, label: 'House load', d: 'M446 320 H298 Q288 320 288 310 V244', watts: data?.load_power },
  ].map(node => {
    const direction = flowDirection(node.kind, node.watts)
    return { ...node, direction, state: FLOW_STATES[node.kind][direction] }
  })
  const [pv, battery, load] = nodes
  // Same corners as the diagram: PV and grid on top, battery and house below
  const readout = (node: (typeof nodes)[number]) => (
    <div className={node.kind} key={node.kind}>
      <dt>{node.label} <span>{node.state}</span></dt>
      <dd>{watts(node.watts)}</dd>
    </div>
  )

  return (
    <div className="inverter-view">
      <div className="inverter-top">
        <section className="card flow-panel">
          <div className="panel-header">
            <div>
              <span className="eyebrow">ECG Solax 12kW · {age !== null ? `${age}s ago` : 'no reading yet'}</span>
              <h2>Energy flow</h2>
            </div>
            <StatusPill label={status.label} tone={status.tone} />
          </div>

          <svg className="flow-diagram" viewBox="0 0 560 400" role="img" aria-label="Energy flow between solar, battery, house and grid">
            <path className="flow-line grid-line" d="M446 80 H298 Q288 80 288 90 V156" />
            {nodes.map(node => (
              <g key={node.kind}>
                <path className="flow-line" d={node.d} />
                <path className={`flow-dots ${node.kind}-line ${node.direction}`} d={node.d} />
              </g>
            ))}

            <g className="inverter-box">
              <rect x="240" y="156" width="80" height="88" rx="14" />
              <rect className="inverter-screen" x="258" y="174" width="44" height="22" rx="4" />
              <circle cx="280" cy="220" r="5" />
            </g>

            <g className={`flow-node pv ${pv.direction ? 'active' : ''}`} transform="translate(80 80)">
              <circle r="34" />
              <g className="glyph"><circle r="6" /><path d="M0 -14V-10M0 10V14M-14 0H-10M10 0H14M-10 -10L-7.5 -7.5M7.5 7.5L10 10M-10 10L-7.5 7.5M7.5 -7.5L10 -10" /></g>
            </g>
            <g className="flow-node grid" transform="translate(480 80)">
              <circle r="34" />
              <g className="glyph"><path d="M-8 13L-2 -13H2L8 13M-5 1H5M-11 -6H11M-6.5 7H6.5" /></g>
            </g>
            <g className={`flow-node battery ${battery.direction ? 'active' : ''}`} transform="translate(80 320)">
              <circle className="soc-track" r="42" />
              <circle className="soc-ring" r="42" pathLength={100} strokeDasharray={`${soc} 100`} transform="rotate(-90)" />
              <circle r="34" />
              <g className="glyph">
                <rect x="-11" y="-6.5" width="20" height="13" rx="2.5" />
                <path d="M11.5 -2.5V2.5" />
                <rect className="glyph-fill" x="-8" y="-3.5" width={(16 * soc) / 100} height="7" rx="1" />
              </g>
            </g>
            <g className={`flow-node load ${load.direction ? 'active' : ''}`} transform="translate(480 320)">
              <circle r="34" />
              <g className="glyph"><path d="M-11 -1L0 -11L11 -1M-8 -3.5V11H8V-3.5M-2.5 11V4H2.5V11" /></g>
            </g>

            <g className="flow-text">
              <text className="flow-label" x="130" y="42">{pv.label}<tspan dx="8">{pv.state}</tspan></text>
              <text className="flow-value" x="130" y="68">{watts(pv.watts)}</text>
              <text className="flow-label end" x="430" y="42">Grid<tspan dx="8">off-grid</tspan></text>
              <text className="flow-value end" x="430" y="68">0 W</text>
              <text className="flow-value" x="130" y="354">{watts(battery.watts)}</text>
              <text className="flow-label" x="130" y="378">{battery.label}<tspan dx="8">{battery.state}</tspan></text>
              <text className="flow-value end" x="430" y="354">{watts(load.watts)}</text>
              <text className="flow-label end" x="430" y="378">{load.label}<tspan dx="8">{load.state}</tspan></text>
            </g>
            <text className="flow-soc" x="80" y="392">{formatNumber(bms?.soc ?? data?.battery_soc)}%</text>
          </svg>

          <dl className="flow-readout">
            {readout(pv)}
            <div>
              <dt>Grid <span>off-grid</span></dt>
              <dd>0 W</dd>
            </div>
            {readout(battery)}
            {readout(load)}
          </dl>
        </section>

        <div className="info-cards">
          <InfoCard title="PV strings" tone="pv" wide rows={[
            // Rows fill two columns left to right: PV1 on the left, PV2 on the right
            ['PV1 voltage', `${formatNumber(data?.pv1_voltage, 1)} V`],
            ['PV2 voltage', `${formatNumber(data?.pv2_voltage, 1)} V`],
            ['PV1 current', `${formatNumber(data?.pv1_current, 2)} A`],
            ['PV2 current', `${formatNumber(data?.pv2_current, 2)} A`],
            ['PV1 power', `${formatNumber(data?.pv1_power)} W`],
            ['PV2 power', `${formatNumber(data?.pv2_power)} W`],
            ['Total PV power', `${formatNumber(data?.pv_power)} W`],
            ['Peak today', pvPeakToday ? `${formatNumber(pvPeakToday.w)} W at ${pvPeakToday.at}` : '--'],
          ]} />
          <InfoCard title="Battery" tone="battery" rows={[
            ['Power (BMS)', bms ? `${formatNumber(bms.power)} W` : '--'],
            ['Power (inverter)', `${formatNumber(data?.battery_power)} W`],
            ['Voltage', `${formatNumber(data?.battery_voltage, 1)} V`],
            ['Current', `${formatNumber(data?.battery_current, 1)} A`],
            ['SOC (BMS)', bms ? `${formatNumber(bms.soc)}%` : '--'],
            ['SOC (inverter est.)', `${formatNumber(data?.battery_soc)}%`],
            ['Temperature (BMS)', bms ? `${formatNumber(bms.temp1, 1)} / ${formatNumber(bms.temp2, 1)} °C` : '--'],
          ]} />
          <InfoCard title="Output" tone="load" rows={[
            ['Load power', `${formatNumber(data?.load_power)} W`],
            ['Voltage', `${formatNumber(data?.load_voltage, 1)} V`],
            ['Frequency', `${formatNumber(data?.load_frequency, 2)} Hz`],
          ]} />
          <InfoCard title="Inverter counters" rows={[
            ['PV today', `${formatNumber(data?.pv_energy_today, 2)} kWh`],
            ['PV total', `${formatNumber(data?.pv_energy_total, 2)} kWh`],
            ['Load today', `${formatNumber(data?.load_energy_today, 2)} kWh`],
            ['Load total', `${formatNumber(data?.load_energy_total, 2)} kWh`],
          ]} />
          <InfoCard title="Device" rows={[
            ['Serial number', <HiddenValue value="72260718000013" label="Serial number" />],
            ['Model', 'CFN12KS-AH2'],
            ['Connection', 'ESP32 Bluetooth'],
            ['Last update', age !== null ? `${age}s ago` : '--'],
          ]} />
        </div>
      </div>

      <EnergyPanel history={history} />
      <PowerPanel days={powerDays} onShowDate={onShowPowerDate} />
    </div>
  )
}

export default function App() {
  const [packs, setPacks] = useState<PackMap>({})
  const [status, setStatus] = useState('Connecting...')
  const [now, setNow] = useState(() => Date.now())
  const [selectedView, setSelectedView] = useState('all')
  const [weather, setWeather] = useState<WeatherData | null>(null)
  const [weatherStatus, setWeatherStatus] = useState('Loading Cataingan weather')
  const [inverter, setInverter] = useState<InverterData | null>(null)
  const [energyHistory, setEnergyHistory] = useState<EnergyHistory | null>(null)
  const [powerDays, setPowerDays] = useState<Record<string, PowerDay>>({})
  // Power history days the page has asked for; (re)subscribed on every connect
  const powerDatesRef = useRef(new Set<string>())
  const [view, setView] = useState<View>(viewFromHash)

  useEffect(() => {
    const onHashChange = () => setView(viewFromHash())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  const clientRef = useRef<mqtt.MqttClient | null>(null)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let cancelled = false

    async function loadWeather() {
      setWeatherStatus('Updating Cataingan weather')

      try {
        const params = new URLSearchParams({
          latitude: String(WEATHER_LATITUDE),
          longitude: String(WEATHER_LONGITUDE),
          current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,cloud_cover,wind_speed_10m',
          daily: 'sunrise,sunset,uv_index_max',
          timezone: 'auto',
          forecast_days: '1',
          _: String(Date.now()),
        })
        const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`, { cache: 'no-store' })
        if (!response.ok) throw new Error('Weather request failed')

        const payload = await response.json()
        const current = payload.current ?? {}
        const daily = payload.daily ?? {}

        if (cancelled) return

        setWeather({
          temperature: Number(current.temperature_2m ?? 0),
          apparentTemperature: Number(current.apparent_temperature ?? 0),
          humidity: Number(current.relative_humidity_2m ?? 0),
          windSpeed: Number(current.wind_speed_10m ?? 0),
          weatherCode: Number(current.weather_code ?? 0),
          cloudCover: Number(current.cloud_cover ?? 0),
          isDay: Number(current.is_day ?? 0) === 1,
          uvIndex: daily.uv_index_max?.[0] ?? null,
          sunrise: daily.sunrise?.[0] ?? null,
          sunset: daily.sunset?.[0] ?? null,
          fetchedAt: Date.now(),
        })
        setWeatherStatus('Cataingan weather live')
      } catch {
        if (!cancelled) setWeatherStatus('Cataingan weather unavailable')
      }
    }

    function refreshWhenVisible() {
      if (document.visibilityState === 'visible') loadWeather()
    }

    loadWeather()
    const refreshTimer = window.setInterval(loadWeather, WEATHER_REFRESH_MS)
    document.addEventListener('visibilitychange', refreshWhenVisible)

    return () => {
      cancelled = true
      window.clearInterval(refreshTimer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [])

  useEffect(() => {
    const client = mqtt.connect(BROKER, {
      username: USERNAME,
      password: PASSWORD,
      reconnectPeriod: 5000,
    })
    clientRef.current = client

    client.on('connect', () => {
      setStatus('Connected')
      client.subscribe([
        'jk-bms/sensor/#',
        ENERGY_HISTORY_TOPIC,
        ...[...powerDatesRef.current].map(date => `${POWER_HISTORY_PREFIX}${date}`),
      ])
    })

    client.on('disconnect', () => setStatus('Disconnected'))
    client.on('error', (e) => setStatus(`Error: ${e.message}`))
    client.on('reconnect', () => setStatus('Reconnecting...'))

    client.on('message', (topic, payload) => {
      if (topic.startsWith(POWER_HISTORY_PREFIX)) {
        try {
          const day: PowerDay = JSON.parse(payload.toString())
          setPowerDays(prev => ({ ...prev, [topic.slice(POWER_HISTORY_PREFIX.length)]: day }))
        } catch {
          // Keep the last good copy if a message is malformed
        }
        return
      }

      if (topic === ENERGY_HISTORY_TOPIC) {
        try {
          setEnergyHistory(JSON.parse(payload.toString()))
        } catch {
          // Keep the last good history if a message is malformed
        }
        return
      }

      if (topic.startsWith(INVERTER_SENSOR_PREFIX) && topic.endsWith('/state')) {
        const field = topic.slice(INVERTER_SENSOR_PREFIX.length, -'/state'.length) as InverterField
        const value = Number(payload.toString())
        if (!Number.isNaN(value)) setInverter(prev => ({ ...prev, [field]: value, updatedAt: Date.now() }))
        return
      }

      const parsed = parseSensorTopic(topic)
      const value = Number(payload.toString())
      if (!parsed?.pack || Number.isNaN(value)) return

      setPacks(prev => {
        const next = prev[parsed.pack] ? { ...prev[parsed.pack], cells: [...prev[parsed.pack].cells] } : emptyPack()
        if (parsed.field === 'cell' && parsed.cell !== undefined) {
          if (parsed.cell < 0 || parsed.cell >= CELLS_PER_PACK) return prev
          next.cells[parsed.cell] = value
        } else {
          const key = SENSOR_FIELDS[parsed.field]
          if (!key) return prev
          next[key] = value
        }
        next.updatedAt = Date.now()
        return { ...prev, [parsed.pack]: next }
      })
    })

    return () => { client.end() }
  }, [])

  const showPowerDate = useCallback((date: string) => {
    powerDatesRef.current.add(date)
    if (clientRef.current?.connected) clientRef.current.subscribe(`${POWER_HISTORY_PREFIX}${date}`)
  }, [])

  const displayPacks = packs
  const livePacks = Object.values(displayPacks)
  const aggregatePack = buildAggregatePack(livePacks)
  const selectedPack = selectedView === 'all' ? 'all' : selectedView
  const selectedPackData = selectedView === 'all' ? aggregatePack : displayPacks[selectedPack]
  const totalSoc = livePacks.length
    ? Math.round(livePacks.reduce((sum, pack) => sum + pack.soc, 0) / livePacks.length)
    : null
  const totalPower = livePacks.reduce((sum, pack) => sum + pack.power, 0)
  const totalCurrent = livePacks.reduce((sum, pack) => sum + pack.current, 0)
  const averageVoltage = livePacks.length
    ? livePacks.reduce((sum, pack) => sum + pack.voltage, 0) / livePacks.length
    : null
  const totalCapacity = livePacks.reduce((sum, pack) => sum + pack.capacity, 0)
  const connectionTone = status === 'Connected' ? 'good' : status === 'Connecting...' || status === 'Reconnecting...' ? 'warning' : 'danger'
  const connectionLabel = status === 'Connected' ? 'MQTT connected' : status

  useEffect(() => {
    document.title = totalSoc !== null ? `${totalSoc}% | JK BMS Monitor` : 'JK BMS Monitor'
  }, [totalSoc])

  return (
    <main className="dashboard-shell">
      <HeaderBar status={connectionLabel} tone={connectionTone} now={now} view={view} />

      {view === 'inverter' ? (
        <InverterView
          data={inverter}
          bms={aggregatePack}
          history={energyHistory}
          powerDays={powerDays}
          onShowPowerDate={showPowerDate}
          now={now}
        />
      ) : (
      <>
      <BatteryDeck averageVoltage={averageVoltage} totalSoc={totalSoc} totalCurrent={totalCurrent} totalPower={totalPower} remainingAh={totalCapacity} weather={weather} weatherStatus={weatherStatus} />

      <InverterPanel data={inverter} now={now} />

      <div className="dashboard-grid">
        <PackPanel
          data={selectedPackData}
          name={selectedPack}
          now={now}
          onSelect={setSelectedView}
          selectedView={selectedView}
        />
        <AlertsPanel packs={displayPacks} now={now} />
      </div>
      </>
      )}
    </main>
  )
}

















