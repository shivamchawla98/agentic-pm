# Know what it costs

Every run records its cost: Claude's reported total, live OpenTelemetry while it runs, or tokens × your prices for agents that only report tokens (`agenticPm.prices`, shown with ~).

- The status bar shows today's spend
- The review page shows each run and the task total
- A task **budget** stops a headless agent when it is reached and moves the task to *Needs input*; starting it again asks first
