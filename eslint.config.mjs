import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'src/generated', 'coverage', 'node_modules', 'openapi.json', '**/*.js'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // C-10: tidak ada hard delete di kode aplikasi. Penghapusan = perubahan status.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name=/^(delete|deleteMany)$/][callee.object.type='MemberExpression']",
          message:
            'Tidak ada hard delete (C-10, BR-23). Ubah status atau pakai deleted_at untuk entitas non-keuangan.',
        },
      ],
    },
  },
);
