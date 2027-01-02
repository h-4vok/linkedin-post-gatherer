# Collection And Export Flow

```mermaid
flowchart TD
    A0[User chooses panel action] --> A{Mode}
    A -->|Manual Start| B[Read capture limit<br/>default 50]
    A -->|Run Full| BF[Start full-run sequence]
    BF --> B
    BF -. no posts .-> L0[Stop full run and notify]
    B --> C[Scan LinkedIn feed]
    C --> D[Scroll 400px to 600px]
    D --> E[Wait 1.5s to 3.5s]
    E --> F[Inspect post container]
    F --> G{Promoted, poll, or suggested?}
    G -->|Yes| H[Skip container]
    G -->|No| I[Extract raw fields<br/>including author proximity]
    I --> J[Normalize item shape<br/>with author_network_proximity]
    J --> K[Deduplicate and store locally]
    J --> K2[Capture ignored sample buffer]
    K --> L{Next pass}
    L -->|Run enrichment| M[Resolve unique authors]
    L -->|Run Full after capture| M
    M --> N[Reuse local author cache]
    N --> O[Open one LinkedIn profile tab at a time]
    O --> P[Extract role and followers]
    P --> Q{Cacheable role or followers?}
    Q -->|Yes| R[Update author cache]
    Q -->|No| R2[Skip cache and log retry]
    R --> R3[Classify author weight]
    R2 --> R3
    R3 --> R4[Persist enrichment snapshot]
    K --> S[User triggers AI validation]
    R4 --> S
    S --> T[Reset items to pending and send chunked Gemini bulk request]
    T --> T2{Chunk retryable?}
    T2 -->|Backoff| T
    T2 -->|Resolved or final| U[Persist interest_validation]
    U --> V[User triggers AI prioritization]
    V --> W[Clear old rankings and send strict Gemini prioritization request]
    W --> W2{Retryable?}
    W2 -->|Backoff| W
    W2 -->|Resolved or final| X[Persist ranking on interested posts]
    X --> Y[Emit AI activity to panel]
    Y --> Z[Update popup counter]
    Z --> AA{Limit reached?}
    AA -->|No| C
    AA -->|Yes| AB{Debug preview or download}
    AB -->|Download result| AC[Compose latest snapshot]
    AC --> AD["Download linkedin_crawl_result_[yyyymmdd-hhmmss].json"]
    AB -->|Ignored debug| AE[Build ignored-samples JSON preview]
    AE --> AF[Copy or inspect in popup]
```

## Notes

- Collection should be resumable and should not duplicate previously captured posts.
- Failures in extraction should be observable and should not corrupt stored results.
- Export is local-only in the current phase.
- The LinkedIn panel downloads the latest stable result snapshot and disables download while the crawler, enrichment, or AI validation is running.
- `Run Full` chains Start, enrichment, and AI validation through background orchestration, pauses on `Stop`, resumes from the current stage, and does not download automatically.
- `Run Full` now finishes with a strict AI prioritization pass that ranks at most five interested posts and always preserves the top 1 when there are only 1 to 4 candidates.
- Author enrichment is sequential, preserves partial progress on cancellation, skips cache writes for authors without useful role or follower signals, and the latest download composes that snapshot with the latest AI validation overlay.
- Enriched author classification may end in `trivial` when enrichment cannot find followers or a strong enough role signal; `low` is reserved for authors with real but weak follower evidence.
- Non-organic feed items are excluded before they enter normalized storage.
- The normalized raw field set always includes `author_network_proximity`, using the visible author label when LinkedIn exposes one and `null` otherwise.
- Gemini validation runs after capture, uses fixed-size sequential chunks, blocks later chunks during backoff, and may leave retryable provider failures as `unresolved` when attempts are exhausted.
- AI prioritization runs only on posts previously marked `interested`, uses its own model/prompt config, and serializes the final ranking as a root-level optional `ranking` field on the selected posts.

