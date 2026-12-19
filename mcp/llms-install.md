# Install Mission Kit MCP

Remote server, nothing to download or build. No account, no API key, no environment variables.

- URL: `https://mcp.missionkit.io/mcp`
- Transport: Streamable HTTP
- Authentication: none

Add it to the client's MCP settings as a remote server:

```json
{
  "mcpServers": {
    "mission-kit": {
      "url": "https://mcp.missionkit.io/mcp"
    }
  }
}
```

Check: the server lists four tools, `search_kit`, `get_skill`, `draft_plan_file` and `draft_handoff_file`.
