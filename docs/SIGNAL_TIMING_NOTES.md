# Signal timing notes (D100, 2026-12-21)

The virtual signal now times its lights with **Webster's method, as given in the Indian signal guideline
IRC:93-1985**. Before this change it used our own rule (green = 5 s + 2 s per vehicle, 15–60 s, decision D73).
The signal is still **virtual**: it drives the dashboard lamps and countdown and controls no real traffic light.

## 1. Source

**IRC:93-1985, "Guidelines on Design and Installation of Road Traffic Signals"**, Indian Roads Congress.
Public scan: https://law.resource.org/pub/in/bis/irc/irc.gov.in.093.1985.pdf (read page by page on 2026-12-21;
the PDF is a scan with no text layer).

What we took from it:

| Clause | What it says (summarised) | Used as |
|---|---|---|
| §22.2 | Cycle lengths in multiples of five, rounded up; maximum preferably 120 s | `CYCLE_ROUND_S = 5`, `MAX_CYCLE_S = 120` |
| §22.3 | Green shared in proportion to the vehicles per lane of each approach | green split by vehicle count |
| §22.6(c) | First vehicle needs 6 s to start; following vehicles a uniform headway of 2 s | `HEADWAY_S = 2` |
| Appendix 3 | Webster's formula Co = (1.5 L + 5) / (1 − Y1 − Y2 …); L = total lost time per cycle; Y = volume / saturation flow of the critical approach | the cycle formula |
| Appendix 3 | Lost time in the example = all ambers + 4 s reaction time per phase | `REACTION_LOST_S = 4` |
| Appendix 3 | The cycle is shared as green in proportion to y | green split |
| Appendix 3 | No vehicular phase shorter than 16 s | `MIN_GREEN_S = 16` |

Webster's formula itself comes from F. V. Webster, *Traffic Signal Settings*, Road Research Technical Paper
No. 39, UK Road Research Laboratory, 1958. IRC:93 uses it in Appendix 3.

## 2. The formula in the project

For each green turn, the backend reads the vehicle count of all four lanes and makes one plan
(`signalPlan` in `backend/utils/signalTiming.js`):

```
L  = 4 phases × (yellow 3 s + all-red 2 s + reaction 4 s) = 36 s      (44 s when the location's risk is High)
C  = 1.5 × L + 5 + 2 × (total vehicles)                                 Webster, see section 3
C  → rounded up to a multiple of 5, at most 120 s                       IRC:93 §22.2
green of a lane = (C − L) × lane vehicles / total vehicles + 4 s        at least 16 s (IRC:93 Appendix 3)
```

Then yellow 3 s and all-red 2 s (4 s when the risk is High), and the next lane: North → East → South → West.

**Example** (North 18, East 25, South 4, West 10 vehicles):
L = 36; C = 54 + 5 + 114 = 173 s → capped at 120 s; C − L = 84.
Greens: North 84 × 18/57 + 4 = **31 s**, East **41 s**, South 9.9 → **16 s** (minimum), West **19 s**.

## 3. Why "2 × total vehicles": where our data differs from the guideline

Webster needs each approach's **flow in vehicles per hour** (y = flow ÷ saturation flow). A recorded video
gives the **number of vehicles in view**, not an hourly flow. So we assume:

- The vehicles in view in a lane (2-second average in its video) are the vehicles that must clear in one cycle.
- With the IRC headway of 2 s per vehicle, one lane discharges 1 vehicle per 2 s (saturation flow 1,800 per hour).
- Then y = 2n ÷ C for a lane with n vehicles, and Y = 2 × (total vehicles) ÷ C.

Putting this into Webster's formula C = (1.5L + 5) / (1 − Y) and solving for C gives exactly
**C = 1.5L + 5 + 2 × total vehicles**. The test `signalTiming.test.js` checks that both forms give the same cycle.

## 4. Assumptions and limits (what is not from IRC:93)

- **Vehicle count instead of hourly flow** (section 3). This is the main assumption.
- **Vehicles, not PCUs.** IRC counts in passenger car units (a bus counts as more than a car). The lane videos
  do carry the vehicle class, but IRC:93 has no PCU table, so every vehicle counts as 1. This is a possible improvement.
- **One lane per approach.** IRC:93 counts vehicles *per lane* (§22.3); we do not know how many lanes each
  approach has, so each approach is treated as one lane.
- **Yellow 3 s and all-red 2 s are kept** from the earlier design. IRC:93's example uses 2 s initial amber and 2 s
  clearance amber. Lost time uses our yellow and all-red plus the IRC 4 s reaction time.
- **Pedestrian minimum green** (IRC:93 §22.1: crossing width ÷ 1.2 m/s + 7 s) is not used, because crossing
  widths are not known. The 16 s minimum is used instead.
- Minimum greens can make the actual cycle a little longer than C (each lane raised to 16 s adds time).
- A lane with no count (no video and no typed count) is left out of the total and gets 16 s. It is never shown as 0.
- High risk: the longer all-red (4 s) is our safety rule, not IRC. It also raises L in the plan.
- The plan is made fresh at every green turn, using each lane's video at its current position.

## 5. What changed in the code

| File | Change |
|---|---|
| `backend/utils/signalTiming.js` | `greenTime` (5 + 2n) replaced by `signalPlan` (Webster, IRC:93). The controller reads all four counts at each green start. The state has a new `timing` object. |
| `backend/__tests__/signalTiming.test.js` | Rewritten for the new timings; new tests for the formula, rounding, the 120 s cap, the 16 s minimum, missing counts and High risk |
| `backend/__tests__/signalApi.test.js` | Expected green times updated; state now includes `timing` |
| `frontend/src/pages/Signals.jsx` | Subtitle names Webster and IRC:93; a line shows the cycle, whether it was capped, and the lost time |
| `frontend/src/__tests__/signals.spec.jsx` | Two tests for the cycle line |

API: `GET /api/signals/:locationId` (and the other signal routes, which return the same state) now include
`timing: {method, lost_time_s, webster_cycle_s, cycle_s, capped, total_vehicles, vehicles, green_s}`.

## 6. What to say in the review

> "The virtual signal uses Webster's method as given in the Indian guideline IRC:93-1985: the cycle length comes
> from Webster's formula, it is rounded to 5 s and capped at 120 s, and the green is shared in proportion to the
> vehicles in each lane, with a 16 s minimum. Our only main assumption is that the vehicles counted by the AI in a
> lane's video are the vehicles to clear in one cycle, because a video gives a count, not an hourly flow."
