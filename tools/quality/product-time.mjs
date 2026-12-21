// ADR-037 P9. Match the ESLint selectors on script ASTs only. Vue SFCs
// continue through vue-eslint-parser in the residual lane.
const bindings = new Set(['formatDate', 'formatTime', 'formatDateTime', 'formatTimestamp']);
const methods = new Set(['toLocaleDateString', 'toLocaleTimeString', 'toLocaleString']);

export default {
  meta: { name: 'product-time' },
  rules: {
    'no-private-format': {
      create(context) {
        function checkBinding(node) {
          if (bindings.has(node.id?.name)) {
            context.report({
              node,
              message: 'ADR-037 P9: use product-time helpers instead of private formatters.',
            });
          }
        }
        return {
          FunctionDeclaration: checkBinding,
          VariableDeclarator: checkBinding,
          CallExpression(node) {
            const method = node.callee.property?.name;
            if (methods.has(method)) {
              context.report({
                node,
                message: `ADR-037 P9: product ${method} banned — use @memoflow/time format.*`,
              });
            }
          },
        };
      },
    },
  },
};
