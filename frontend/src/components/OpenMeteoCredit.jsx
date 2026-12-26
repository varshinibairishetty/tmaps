// src/components/OpenMeteoCredit.jsx
//
// The credit Open-Meteo requires wherever its weather data is shown (CC BY 4.0, https://open-meteo.com/en/licence).
// Renders nothing for any other provider.

/** True when a provider name is Open-Meteo, e.g. "Open-Meteo" or "open-meteo (forecast API)". */
export function isOpenMeteoProvider(provider) {
  return typeof provider === 'string' && /open-meteo/i.test(provider)
}

export default function OpenMeteoCredit({ provider }) {
  if (!isOpenMeteoProvider(provider)) return null
  return (
    <span className="rs-small rs-muted" data-testid="open-meteo-credit">
      <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Weather data by Open-Meteo.com</a>
      {' '}(<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>)
    </span>
  )
}
