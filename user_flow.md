
```mermaid
flowchart TD
    A([Start]) --> B[Open Codex or Claude Code]
    B --> C[Work on a project]
    C --> D{Need to switch agents?}

    D -->|No| C
    D -->|Yes| E[Exit current agent]
    E --> F[Run palesnake switch]
    F --> G[Identify source session]
    G --> H[Import new session events]
    H --> I[Update SQLite database]
    I --> J[Reconstruct active context]
    J --> K[Capture workspace changes]
    K --> L[Convert to target session format]
    L --> M{Is generated session valid?}

    M -->|No| N[Report error]
    N --> O[Preserve original session]
    O --> P([Stop migration])

    M -->|Yes| Q[Save target session]
    Q --> R[Launch target native CLI]
    R --> S[Resume migrated session]
    S --> C
```
