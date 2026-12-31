"""The Claude Code agent of the records arms of OrgBench (RUNNER.md, "The records arms").

Harbor's `claude-code` agent has `--append-system-prompt` and
`--allowedTools`, but no way to replace the system prompt, to remove the
built-in tools, or to use only the MCP servers of a config. The harness that
the records arms copy used all three. This agent adds these flags as
options, and changes nothing else. `run.py` names it with `import_path` and
puts this folder on the PYTHONPATH of Harbor.
"""

from typing import Annotated

from harbor.agents.installed.claude_code import ClaudeCode, ClaudeCodeOptions
from harbor.agents.options import Cli
from pydantic import Field


class RecordsOptions(ClaudeCodeOptions):
    system_prompt: Annotated[str | None, Cli("--system-prompt")] = Field(default=None, description="The system prompt, in place of the one of Claude Code.")
    # "" removes each built-in tool: the agent has only MCP tools.
    tools: Annotated[str | None, Cli("--tools")] = Field(default=None, description="The built-in tools.")
    mcp_config: Annotated[str | None, Cli("--mcp-config")] = Field(default=None, description="The MCP servers, as JSON.")
    strict_mcp_config: Annotated[bool | None, Cli("--strict-mcp-config")] = Field(default=None, description="Only the servers of --mcp-config.")


class RecordsClaudeCode(ClaudeCode):
    options_model = RecordsOptions
    options: RecordsOptions
