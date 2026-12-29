"""Checks the Worker with the official MCP Python client."""
import asyncio
import json
import os
import sys

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client


async def main():
    async with httpx2.AsyncClient(headers={"Authorization": f"Bearer {os.environ['TOKEN']}"}) as http:
        async with Client(streamable_http_client(sys.argv[1], http_client=http)) as c:
            tools = (await c.list_tools()).tools
            result = await c.call_tool("get_profile", {})
            print(f"{len(tools)} tools, first name {json.loads(result.content[0].text)['first_name']}")

asyncio.run(main())
