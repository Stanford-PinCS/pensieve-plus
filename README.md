For the paper, see: [Pensieve Plus: Characterizing Student Programming Behaviors Through Longitudinal Code Trajectories](https://doi.org/10.1145/3795867.3831019) (SIGCSE Virtual 2026).

To run:

* Requires Node.js 20.6+, Python 3.10+, and git on the same host as `pensieve-api`. Ollama (default model `llama3.2:3b`) is optional; it powers the OH Dashboard's progression graph.
* Start the API:
  ```sh
  cd pensieve-api
  npm install
  python3 -m venv venv && source venv/bin/activate
  pip install -r python/requirements.txt
  cp .env.example .env     # each setting is explained in the file
  npm start                # runs on PORT (default 8080)
  ```
* Start the frontend:
  ```sh
  cd pensieve-app
  npm install
  cp .env.example .env     # VITE_BRIDGE_TOKEN must equal pensieve-api's API_TOKEN
  npm run dev              # http://localhost:5173/pensieve/client/
  ```
  The frontend is served at `/pensieve/client/` (set by `base` in `vite.config.js` and `basename` in `main.jsx`). Change both if you serve it elsewhere.

To set up a course:

* Put reference solutions under `ROOT_DIR/<assignment>/<file>`. Make `<file>` a folder to allow several valid solutions; each student is compared to the closest one.
* Edit `METHODS_BY_ASSIGNMENT_AND_FILE` in `pensieve-api/server.cjs` to list the required methods.
* Edit `pensieve-api/lib/dueDates.js` for due dates (ISO 8601, e.g. `"2026-10-14T17:00:00"`).
* Add `auto_commit.sh` (macOS/Linux) or `auto_commit.ps1` (Windows) to the starter project, fill in `STUDENT`, `ASSIGNMENT`, `UPLOAD_URL` and `WATCH_FILES`, and call it from the build or run step (`./auto_commit.sh --build-hook` or `--run`). Students need git, plus zip, rsync and curl (macOS/Linux) or `tar.exe` and `curl.exe` (Windows 10+).
* `UPLOAD_URL` must point to a receiver you host, since `pensieve-api` doesn't accept uploads. It should save the file to `UPLOADS_ROOT/<student>/<assignment>/` and reject names containing `/`, `\` or `..`. Any other way of getting zips into that folder works too.

Description of relevant files:

* `auto_commit.sh`, `auto_commit.ps1`: student-side snapshot scripts
* `pensieve-api/`: Node.js/Express backend plus a local Python similarity engine
  * `server.cjs`: API entry point; also holds the per-assignment method list
  * `lib/`: status classification, due dates, student history, commit summaries, optional LLM code review
  * `python/`: `CodeSimilarity.py` (per-method embedding similarity), `BatchSimilarity.py` (offline batch CLI)
  * `data/`: runtime state and editable review instructions (`reviewInstructions.txt`)
* `pensieve-app/`: Vite + React frontend
  * Class Dashboard: every student with a status label, average similarity, active time, and largest similarity jump during a burst
  * TA Dashboard: one student's commits, code at each commit with added lines highlighted, and charts for lines of code, lines changed, and similarity
  * OH Dashboard: per-method progression graph of scrapped, current, and in-progress approaches

Optional LLM code review: set `LLM_API_KEY` in `pensieve-api/.env`. Note that, depending on the LLM used, student code is sent to that provider, so check your institution's rules first.

If you use Pensieve Plus in research, please cite the paper above. MIT license, see [LICENSE](LICENSE). From [Stanford PinCS](https://pincs.stanford.edu).
