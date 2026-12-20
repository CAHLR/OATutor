# oatutor-qa

Scripts that check that the answers stored in the content are actually accepted
by the app. More details (limitations, what each status means) are at the top of
each script.

- `check_answers.py` checks that the grader can read every stored answer. Also
  flags answers that are the same as the question and duplicate questions. Free
  and fast (whole content pool in a few seconds).
- `check_problems.py` opens each problem in the app with Playwright, types the
  stored answer and checks it's marked correct. Needs `npm start`.
- `check_with_ai.py` has an AI (OpenAI by default) solve each question and checks
  its answer with the app's grader, to find wrong stored answers or correct
  answers that get rejected. Every flag needs a person to look at it.

## Setup

```bash
# repo root
npm install

# this folder
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
playwright install chromium
```

For `check_problems.py`, run the app in dev mode first:

```bash
# repo root
echo 'REACT_APP_BUILD_TYPE=development' >> .env
npm start
```

For `check_with_ai.py`, add the key: `export OPENAI_API_KEY=...`

## Run

```bash
python check_answers.py --course "SJSU 1018"
python check_problems.py --course "SJSU 1018" --sample 20
python check_with_ai.py --course "SJSU 1018" --sample 10
python check_with_ai.py --ids a17ac4finverse16 --ai stored   # free test, no AI
```

Results go in `results/<script>/<course>.csv`, only with the problems that were
flagged.

## On GitHub

Actions tab > **Content checks** > **Run workflow**, then pick the script and a
course (or leave it empty for everything). The CSVs are under Artifacts at the
bottom of the run. `check_with_ai` needs the `OPENAI_API_KEY` repo secret, or
pick `ai: stored` to test it for free.
