# Graphify

`graphify-out/graph.json` is the generated code graph for this repository. It records nodes and relationships extracted from the source tree for codebase navigation. Graphify sidecar metadata is ignored; the graph JSON itself is tracked and uses the `graphify` merge driver.

## Query commands

Run these commands from the repository root. They use `graphify-out/graph.json` by default.

```sh
graphify query "How does ingestion reach retrieval?"
graphify path "src/ingest-directory.js" "src/postgres-store.js"
graphify explain "src/ingest-directory.js"
graphify affected "src/postgres-store.js"
graphify god-nodes
graphify tree --graph graphify-out/graph.json --output graphify-out/GRAPH_TREE.html
graphify export html --graph graphify-out/graph.json
```

- `query` performs a breadth-first traversal for a question. Add `--dfs` for a depth-first traversal.
- `path` finds the shortest path between two nodes.
- `explain` describes a node and its neighbors.
- `affected` reverse-traverses nodes impacted by a node.
- `god-nodes` lists the most connected architectural hubs.
- `tree` writes a D3 collapsible-tree HTML view.
- `export html` writes an interactive HTML graph view.

### `look` replacement

`look` is not available in Graphify **0.9.103**. Use `query` for a graph question, `path` for a connection between two nodes, and `explain` for one node. Use `tree` or `export html` when you need visual browsing.

## Git hooks

Install or refresh the hooks with:

```sh
graphify hook install
```

The installed Graphify hooks are:

- `post-commit`
- `post-checkout`
- `post-merge`
- `post-rewrite`

There is no Graphify `pre-push` or `post-push` hook. Pushing does not regenerate the graph.

## Regenerate the graph

For the normal incremental code refresh, run:

```sh
graphify update .
```

After a refactor that removes files or nodes, force the update so the graph may shrink:

```sh
graphify update . --force
```

For a complete code-only rebuild, run:

```sh
graphify extract . --code-only --out .
```

Check the result with:

```sh
python3 -m json.tool graphify-out/graph.json >/dev/null
```
