# Twiggy Genie (starter)

Run: `npm install` then `npm run dev`

Test token:

    curl -X POST localhost:3000/api/eval/token -H 'content-type: application/json' \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

MCP Inspector: connect with Streamable HTTP to http://localhost:3000/mcp using the token as bearer.

## Status
- Done (untested): 8 MCP tools, guardrails, eval token
- Missing: real dataset, database, sign up/login and address, Commerce REST API,
  full search filters, Genie web app, evals, tests, ARCHITECTURE.md, deployment

## AI usage log
- Claude wrote the initial guardrails, MCP server and sample data.
