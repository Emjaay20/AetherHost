# Node.js runtime version opt-in

For applications using the `nodejs` runtime, set the application environment
variable `AETHER_NODE_VERSION` to `22` or `24` and redeploy to opt into that
Node major version. These are allow-listed platform choices, not arbitrary
image names. Invalid values stop provisioning before an existing deployment is
replaced. Other runtimes are unaffected.

Existing Node applications remain on their existing Node 18 default unless
they opt in. Node 18 is end-of-life and this default is a compatibility bridge,
not a recommended long-term configuration. Test each application with a
supported version and migrate deliberately; switching a Node major version can
break application dependencies. This setting selects a runtime image only; it
does not build frontends automatically, solve Dockerfile detection, or prove an
application's health. The runtime still executes the project's npm commands.
