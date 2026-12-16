# @gabbrieu/adonis-autoswagger

Gere OpenAPI 3.0.3 a partir dos fontes TypeScript de uma aplicação AdonisJS 6. O CLI lê o projeto com a Compiler API do TypeScript. O servidor pode servir somente os arquivos JSON e YAML gerados no build.

Requer Node.js 22 ou superior. O pacote inclui o TypeScript nas dependências de geração. A importação do decorator, das interfaces gráficas e a leitura de artefatos não carregam o compilador.

## Começando

```sh
npm install @gabbrieu/adonis-autoswagger
```

Na raiz da aplicação, o CLI descobre `config/swagger.ts` automaticamente. Se o arquivo não existir, usa os padrões do pacote.

```sh
yarn adonis-autoswagger
```

A geração lê o objeto exportado como `default` pela AST, sem importar ou executar os módulos da aplicação. Você pode reutilizar o arquivo existente, inclusive com constantes, imports, reexports, aliases, arrays, spreads, `as const` e `satisfies`. Exemplo de `config/swagger.ts`:

```ts
import type { SwaggerOptions } from '@gabbrieu/adonis-autoswagger'

const prefix = '/v1/partners'
export default {
  mode: {
    development: 'ast',
    staging: 'artifact',
    production: 'artifact',
  },
  info: { title: 'Partners API', version: '1.0.0' },
  persistAuthorization: true,
  entrypoints: ['start/routes.ts'],
  include: [`${prefix}/*`],
  exclude: [`${prefix}/internal/*`],
  models: {
    include: ['#models', 'app/types/public.ts', 'app/dto/**/*.ts'],
    exclude: ['app/models/internal/**'],
  },
  validators: {
    include: ['app/validators/public', 'app/validators/shared.ts'],
    exclude: ['**/private/**'],
  },
  output: { json: 'openapi/public.json', yaml: 'openapi/public.yml' },
} satisfies SwaggerOptions
```

### Um único export para todos os ambientes

No servidor, importe a mesma configuração em `start/routes.ts` e passe o objeto a `json()` ou `docs()`. Assim o runner conhece o modo e os caminhos dos arquivos mesmo sem os fontes.

```ts
import router from '@adonisjs/core/services/router'
import AutoSwagger from '@gabbrieu/adonis-autoswagger'
import swagger from '#config/swagger'

router.get('/swagger', () => AutoSwagger.json(undefined, swagger))
router.get('/swagger.yml', async ({ response }) => {
  response.type('application/yaml')
  return AutoSwagger.docs(undefined, swagger)
})
router.get('/docs', () => AutoSwagger.ui('/swagger', swagger))
```

Acesse `/docs` para visualizar a documentação. Se o seu filtro incluir essas rotas, adicione-as a `ignore`.

- `json()` devolve um objeto e `docs()` devolve texto YAML. A cada chamada, o mapa `mode` escolhe a entrada correspondente ao valor exato de `process.env.NODE_ENV`. No exemplo, `development` gera por AST, enquanto `staging` e `production` leem os arquivos de `output` sem carregar o compilador. Um arquivo ausente gera erro, sem regeneração.
- Use chaves personalizadas para outros ambientes. Quando `NODE_ENV` estiver ausente ou sem correspondência, vale `mode.default` ou, na ausência dessa chave, `artifact`. Por exemplo, `mode: { development: 'ast', default: 'artifact' }` cobre todos os demais ambientes com os arquivos prontos.
- O mapa aceita apenas `'ast'` e `'artifact'`. O modo legado continua disponível pela opção explícita `mode: 'legacy'` na API. O mapa tem prioridade sobre `productionEnv`.
- Com um mapa, o CLI, `generate()` e `writeFile()` sempre geram por AST, inclusive com `NODE_ENV=production`. Isso permite usar o mesmo arquivo no builder e no runner.

### Seleção da configuração

- A raiz vem de `--root` ou de `path` na API programática, com o diretório atual como padrão. A leitura estática ignora o campo `path` dentro do arquivo TypeScript. Pode manter expressões antigas como `path.dirname(url.fileURLToPath(import.meta.url)) + "/../"`. A geração não precisa avaliá-las.
- `--config arquivo.ts` ou `--config arquivo.json` seleciona um único arquivo em lugar da descoberta automática. O caminho desse arquivo é relativo ao diretório atual. `--no-config` desativa a descoberta. A API de geração AST oferece as mesmas opções com `configFile: 'arquivo.ts'` ou `configFile: false`.
- Flags e opções explícitas da API substituem cada opção de primeiro nível do arquivo, inclusive listas e objetos inteiros. Repita `--entry`, `--include` e `--exclude` para fornecer listas. `--json` e `--yaml` selecionam os formatos e substituem `output`. Os destinos são relativos à raiz. Os padrões são `swagger.json` e `swagger.yml`.
- Use `--tsconfig` quando os imports da própria configuração dependem de aliases de outro projeto TypeScript. A leitura de artefatos prontos e o modo legado não descobrem arquivos de configuração.
- Uma expressão dinâmica, como `env.get(...)`, gera diagnóstico com arquivo e posição. `strict: true` ou `--strict` transforma avisos em erros. Um filtro, destino, arquivo de entrada, modo, opção de compilação ou spread de primeiro nível que não possa ser resolvido interrompe a geração mesmo fora do modo estrito. Assim uma exclusão dinâmica não expõe rotas privadas. Forneça valores estáticos ou substitua a opção na chamada.

```sh
# Reaproveita os metadados do config/swagger.ts e altera o grupo e os destinos
yarn adonis-autoswagger --include '*/b2b/*' --json openapi/b2b.json --yaml openapi/b2b.yml

# Seleciona outra configuração para uma especificação independente
yarn adonis-autoswagger --config config/internal.ts --strict
```

Para experimentar neste repositório, depois de instalar as dependências:

```sh
npm run build
node dist/cli.js --root tests/fixtures/offline --config tests/fixtures/offline/options.json \
  --json ../../../dist/partners.json --yaml ../../../dist/partners.yml --strict
```

A [fixture](tests/fixtures/offline) inclui imports por efeito colateral, métodos estáticos, macros, relações cíclicas, rotas inválidas filtradas e inicializadores que lançam erros. A geração não requer Adonis inicializado, banco, rede, credenciais ou `.env`.

## Builder e runner

Gere antes de compilar a aplicação. O exemplo abaixo é um trecho de Dockerfile para uma aplicação com npm, lockfile e diretório de trabalho `/app`. Ajuste a instalação de dependências do runner conforme o empacotamento da aplicação.

```dockerfile
FROM node:22 AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN ./node_modules/.bin/adonis-autoswagger --strict
RUN node ace build

FROM node:22 AS runner
WORKDIR /app
COPY --from=builder /app/build/ ./
RUN npm ci --omit=dev
COPY --from=builder /app/openapi/ ./openapi/
CMD ["node", "bin/server.js"]
```

O exemplo usa o `output` de `config/swagger.ts` acima. Copie os arquivos para os mesmos caminhos relativos à raiz da aplicação no runner. A geração offline não altera os requisitos de ambiente do próprio `node ace build` nem do servidor.

## API programática e documentos independentes

```ts
import swagger, { type SwaggerOptions } from '@gabbrieu/adonis-autoswagger'

const shared: SwaggerOptions = {
  mode: 'ast', path: process.cwd(), tsconfig: 'tsconfig.json', strict: true,
  ignore: ['/docs', '/openapi.*'],
  authMiddlewares: ['partnerAuth'],
  defaultSecurityScheme: 'Partners',
  defaultSecurityScopes: ['read'],
  securitySchemes: {
    Partners: {
      type: 'oauth2',
      flows: { clientCredentials: { tokenUrl: '/token', scopes: { read: 'Read' } } },
    },
  },
}
const partners = { ...shared, include: ['/b2b/*'], output: { json: 'openapi/b2b.json' } }
const staff = { ...shared, include: ['/staff/*'], output: { yaml: 'openapi/staff.yml' } }
await Promise.all([swagger.writeFile(undefined, partners), swagger.writeFile(undefined, staff)])
const spec = await swagger.generate(partners)
const yaml = swagger.jsonToYaml(spec)
```

Cada geração cria um `Program`, um `TypeChecker` e um conjunto próprio de componentes. `generate(options, routes?)` sempre gera em memória. `writeFile(routes, options)` gera e grava os formatos escolhidos. Use destinos diferentes em chamadas concorrentes.

Se já dispõe de `router.toJSON()`, use `await swagger.json(router.toJSON(), partners)` ou `await swagger.docs(router.toJSON(), partners)`. Aceitamos uma lista ou um objeto com listas de rotas, handlers inline, referências em string e tuplas lazy. Para dados serializados, use nomes de middleware em um array ou em `meta.resolvedMiddleware`. O modo AST não chama métodos de coleções de middleware da aplicação. Forneça `security` em um override se o dado serializado não contiver esses nomes. Uma classe eager entregue como valor runtime perde o caminho do import. Prefira a tupla lazy ou a leitura da rota no próprio fonte.

As interfaces `ui(url, options)`, `scalar(url, proxyUrl?)`, `rapidoc(url, style?)` e `stoplight(url, theme?)` continuam disponíveis. O HTML dessas interfaces usa recursos de CDN.

## Mostrar apenas operações documentadas

Desde a versão 2.1, use `onlyDocumented: true` para gerar uma referência a partir das rotas da aplicação, sem manter uma segunda lista de endpoints.

```ts
import type { SwaggerOptions } from '@gabbrieu/adonis-autoswagger'

export default {
  entrypoints: ['start/routes.ts'],
  onlyDocumented: true,
  exclude: ['/partners', '/partners/*', '/documentation'],
  strict: true,
  output: { json: 'openapi/internal.json' },
} satisfies SwaggerOptions
```

- Um método com `@AutoSwagger(OrdersDocumentation.index())` entra em todos os caminhos que apontam para ele e passam pelos filtros. Um POST sem documentação fica de fora mesmo quando compartilha o caminho de um GET documentado.
- Para documentar sem decorator, inclusive um handler inline, use `overrides: { 'GET /health': { summary: 'Estado do serviço' } }`. O override substitui os metadados do decorator naquela operação. Exclusões e `@no-swagger` continuam valendo.
- Objetos vazios, nomes de método, comentários comuns e respostas geradas automaticamente não qualificam a operação. O padrão é `onlyDocumented: false`. Também funciona com rotas serializadas e com a opção `--only-documented` do CLI.
- O filtro é aplicado durante a geração. Ao usar `mode: 'artifact'`, recrie o arquivo no builder sempre que mudar a seleção. Proteja o acesso ao arquivo e à rota da documentação separadamente.

## Seleção e referências

- As rotas começam em `start/routes.ts` ou em `entrypoints`. O leitor acompanha imports locais por efeito colateral, grupos aninhados, `prefix`, `use`, `middleware`, parâmetros `:id`, handlers inline, strings, tuplas lazy e imports diretos. Reconhece verbos HTTP, `any`, `route` e `match` com lista de verbos estática. Omite HEAD quando GET já está presente. Em uma entrada PUT/PATCH conjunta, `preferredPutPatch` escolhe o verbo (padrão PUT).
- `router.resource` e `router.shallowResource` aceitam nomes aninhados, `only`, `except`, `apiOnly`, `params` e middleware por ação. Com `onlyDocumented`, ações convencionais ausentes de um controller parcial ficam de fora. Um controller inexistente, um método de tupla inválido ou uma ação ausente com override continuam causando erro.
- Em condições booleanas literais, o leitor segue o ramo ativo. Com `onlyDocumented`, se a condição depender do ambiente, o leitor considera os dois ramos de `if` e ternários, além do lado direito de `&&` e `||`, sem executar o projeto. Assim, a referência pode incluir uma operação documentada habilitada só em outro ambiente. Use `exclude`, entradas específicas ou rotas serializadas para restringi-la. Operações duplicadas geram erro.
- `include` seleciona padrões originais do Adonis depois dos prefixos, por exemplo `POST /b2b/token` ou `/v?/users/*`. Nas rotas, `*` atravessa barras e `?` representa um caractere. `exclude` e o antigo `ignore` sempre prevalecem. O filtro é aplicado antes de resolver o handler.
- `models` e `validators` são independentes. Cada `include` substitui suas raízes padrão. `[]` desabilita a categoria. Um diretório inclui descendentes, um arquivo seleciona aquele fonte, `*` e `?` atuam em um segmento e `**` atravessa diretórios. As exclusões prevalecem. Use caminhos relativos, absolutos ou aliases. O leitor considera `tsconfig.json`, `extends`, `paths`, `package.json#imports` e imports JS apontando para TS.
- As raízes padrão abrangem `app/models`, `app/interfaces`, `app/types` e `app/validators`, suas variantes com inicial maiúscula e os aliases convencionais. Inclua também arquivos de campos compartilhados dos validators. Os arquivos de registro de macros e helpers precisam pertencer ao programa TS. Podem ficar fora das raízes dos schemas. Exclusões explícitas e `@no-swagger` restringem a análise desses auxiliares.
- O compilador pode ler dependências do projeto para resolver símbolos. Os filtros de schemas controlam a publicação. Um símbolo excluído ou marcado com `@no-swagger` não é publicado. Uma referência a ele causa erro. Oculte o campo que aponta para ele ou forneça uma representação pública explícita.
- Somente componentes alcançáveis entram na especificação. O percurso segue `$ref` locais em parâmetros, respostas, headers, requests, arrays, composições, propriedades, discriminadores e ciclos. Referências externas ficam intactas, sem download. `components` recebe definições OpenAPI declarativas. Definições ausentes, colisões e referências ambíguas causam erro. Use um símbolo importado ou restrinja as fontes. Instâncias genéricas recebem um sufixo estável segundo seus argumentos.
- `info`, `servers`, `tags`, `security` e `securitySchemes` aceitam metadados OpenAPI. Mantemos BearerAuth, BasicAuth e ApiKeyAuth e mesclamos os esquemas fornecidos, inclusive OAuth2. `auth`, `auth:api` e `authMiddlewares` ativam o esquema padrão. Os escopos vêm de `defaultSecurityScopes`. O decorator pode definir `security` por operação. `tagIndex` conta segmentos a partir da barra inicial. Em `/api/v1/users`, use 3 para USERS.

## Decorators

```ts
import { AutoSwagger } from '@gabbrieu/adonis-autoswagger'
import { tokenValidator } from '#validators/public/token'
import Account from '#models/account'

export class B2BAuthControllerDocumentation {
  static token() {
    return {
      operationId: 'issueToken',
      tag: 'sessions',
      summary: 'Emitir token',
      description: 'Abre uma sessão de parceiro.',
      requestBody: tokenValidator,
      responseBody: {
        200: {
          body: { account: Account, token: 'string' },
          example: { token: 'example', account: { id: 1 } },
          description: 'Autenticado',
        },
        401: { description: 'Credenciais inválidas' },
      },
      paramHeader: { 'X-Request-Id': { type: 'string', required: true } },
    }
  }
}

export default class AuthController {
  @AutoSwagger(B2BAuthControllerDocumentation.token())
  async token() {}
}
```

A classe de documentação pode estar em outro arquivo, inclusive via reexport. O analisador lê o retorno estático de um método sem argumentos com constantes locais, objetos, arrays e spreads. Não importa controllers, invoca decorators nem executa o método.

Também aceita `@AutoSwagger({ ... })`, `requestFormDataBody`, `paramPath`, `paramQuery`, `paramHeader`, `paramCookie`, `paramUse` e `responseHeaderUse`. Reutilize parâmetros com `common.parameters` e cabeçalhos com `common.headers`. Exemplo:

```ts
@AutoSwagger({
  requestFormDataBody: { picture: { type: 'string', format: 'binary', required: true } },
  paramPath: { id: { type: 'integer' } },
  paramQuery: { sort: { enum: ['name', 'date'] } },
  paramUse: ['paging'],
  responseHeaderUse: { 200: ['tracing'] },
  responseBody: { 200: '<Account[]>.with(relations).paginated(data,meta)' },
})
```

Use `<Account>` ou `<Account[]>` para referências em string. `.only()`, `.exclude()`, `.with()` e `.append()` afetam exemplos. Para restringir o contrato publicado, declare um DTO público. `showFullPath` e `hideControllerPath` controlam a exibição do controller na descrição.

### Models e DTOs

Classes, interfaces, aliases de tipos, herança, literais, unions, interseções, arrays e genéricos simples são resolvidos por símbolo. Relações Lucid como `HasMany<typeof User>` e `BelongsTo<typeof Team>` geram referências. Campos privados, estáticos, `serializeAs: null` e `@no-swagger` são omitidos. `snakeCase` é verdadeiro por padrão nos models e interfaces. Os campos Vine preservam a grafia HTTP.

```ts
export default class Account extends BaseModel {
  @column()
  // @required @format(uuid) @example(123e4567-e89b-12d3-a456-426614174000)
  declare publicId: string

  // @enum(active,disabled) @props({"minLength":3})
  declare status: string

  // @no-swagger
  declare internalKey: string
}
```

Use `@required` em classes. Campos obrigatórios em interfaces e tipos de objeto são inferidos pela ausência de `?` e `undefined`. `@props` recebe JSON válido. Um comentário `@no-swagger` antes da entidade oculta toda a declaração.

## VineJS e macros

O leitor segue `vine.compile`, `vine.create`, `vine.object`, arrays, records, objetos compartilhados, `.clone()`, `.getProperties()`, spreads, enums importados e `Object.values`. Interpreta restrições estáticas comuns como limites, tamanhos, email, UUID, expressões regulares literais sem flags, `optional` e `nullable`. Um `transform` posterior não muda a representação de entrada.

### Inferência automática

Nenhum cadastro é necessário para macros reconhecíveis. Este é o trecho de uso da [fixture de entrada](tests/fixtures/offline/contracts/input.ts):

```ts
vine.compile(vine.object({
  doc: vine.document({ type: 'both' }).transform(value => onlyNumbers(value)),
  personal: vine.document({ type: 'cpf' }).nullable().optional(),
  business: vine.document({ type: 'cnpj' }),
  date: vine.datetime({ format: 'yyyy-MM-dd' }),
  otherDate: vine.datetime().format('dd/MM/yyyy'),
  code: vine.shortCode({ long: false }),
}))
```

Veja [registros](tests/fixtures/offline/start/macros.ts), [classes](tests/fixtures/offline/extensions/classes.ts) e [helpers e regras](tests/fixtures/offline/extensions/helpers.ts). O leitor associa o receptor de `Vine.macro` ou `VineString.macro` ao import, segue aliases, factories, construtores, `super`, a entrada de `BaseLiteralType<Input, Output, CamelCaseOutput>`, `schemaName`, `symbols.SUBTYPE` e regras de `createRule`. A análise é independente para cada campo e propaga argumentos, defaults e ramificações estáticas. O resultado depende do código disponível:

- Os três campos de documento recebem strings. As descrições inferidas são **CPF ou CNPJ** para `both`, **CPF** para `cpf` e **CNPJ** para `cnpj`. As opções de configuração não viram um enum do campo. Expressões regulares usadas internamente nos [predicados](tests/fixtures/offline/extensions/predicates.ts) e cálculos de verificação não impõem padrões ao texto enviado.
- A macro de data da fixture recebe texto ou milissegundos e converte ambos em um `DateTime` no servidor. O formato `yyyy-MM-dd` se aplica ao texto. A análise acompanha a troca de formato por `.format(...)` mesmo quando o método clona as validações. `DateTime.fromISO` descreve texto ISO 8601 sem exigir horário. Instâncias de Date e Luxon não aparecem como entrada HTTP.
- A terceira macro retorna uma cadeia Vine com tamanho mínimo e padrão conforme a opção. O código do pacote não depende dos nomes dessas três macros.

O gerador aproveita siglas em nomes de funções booleanas como `validateCPF` e `isValidCNPJ` quando a regra rejeita a falha com `field.report()`. Ele usa “ou” quando identifica alternativas por `a || b` ou pela segunda tentativa `if (!ok) ok = outroTeste(valor)`. Testes independentes ou unidos por `&&` não são apresentados como alternativas. Para escolher outro texto ou idioma, defina `schema.description` em `vine.macros` ou `vine.fields`.

O analisador distingue o valor recebido dos resultados de operações como `trim()`, `encodeURI()`, `String(...).replace(...)` e testes de regex. Ele segue os dois caminhos quando a decisão depende do conteúdo da requisição. Nenhuma amostra é criada ou validada. Uma rejeição direta por `if (!regex.test(value)) field.report(...)` pode estabelecer um `pattern` quando a expressão é literal, sem flags, e testa a entrada original. `field.mutate()` e `.transform()` afetam a saída do servidor.

Chamadas externas sem implementação disponível, comparações com `field.parent` e datas relativas a `DateTime.local()` ainda exigem metadados quando fazem parte da validação. Use `--strict` para localizar esses casos. O reconhecimento das operações nativas usa os símbolos do TypeScript, preservando os diagnósticos de funções do projeto com o mesmo nome.

### Datas com uma ou duas formas de entrada

Quando a macro aceita texto e números, o OpenAPI usa `oneOf` com o texto primeiro. Para `yyyy-MM-dd`, o exemplo principal começa em `"2026-01-15"`. O ramo numérico traz um exemplo de timestamp Unix em milissegundos. Os exemplos automáticos de data no mesmo objeto usam dias consecutivos na ordem dos campos. Isso ilustra intervalos sem impor regras de validação entre datas.

O conversor pode ser compartilhado por várias macros. O gerador respeita os tipos de entrada declarados em `BaseLiteralType` e reconhece rejeições diretas no início de `createRule`, como `if (typeof value !== 'string') field.report(...)`. Se apenas um tipo JSON for aceito, ele aparece diretamente no schema, sem `oneOf`.

Para publicar exclusivamente o formato em texto mesmo quando o servidor também recebe números, inclua este trecho na configuração. A substituição afeta somente a documentação das chamadas com esses argumentos.

```ts
vine: {
  macros: {
    datetime: {
      args: [{ format: 'yyyy-MM-dd' }],
      replace: true,
      schema: { type: 'string', format: 'date', example: '2026-01-15' },
    },
  },
},
```

### Extensão declarativa opcional

```ts
import type { VineOptions } from '@gabbrieu/adonis-autoswagger'

const vine: VineOptions = {
  macros: {
    document: [
      { args: [{ type: 'both' }], schema: { type: 'string', description: 'CPF ou CNPJ' } },
      { args: [{ type: 'cpf' }], schema: { type: 'string', description: 'CPF' } },
      { args: [{ type: 'cnpj' }], schema: { type: 'string', description: 'CNPJ' } },
    ],
    datetime: {
      args: [{ format: 'yyyy-MM-dd' }],
      replace: true,
      schema: { oneOf: [
        { type: 'string', format: 'date' },
        { type: 'number', description: 'Milissegundos desde a época Unix' },
      ] },
    },
  },
  rules: {
    exists: { schema: { description: 'O registro deve existir' } },
    unique: { schema: {} },
    after: { schema: { description: 'Deve ser posterior à data de referência' } },
    format: {
      args: ['dd/MM/yyyy'], replace: true,
      schema: { oneOf: [
        { type: 'string', description: 'dd/MM/yyyy' },
        { type: 'number', description: 'Milissegundos desde a época Unix' },
      ] },
    },
  },
  fields: {
    'loginValidator.personal': { schema: { type: 'string', description: 'CPF do titular' } },
  },
}
```

Inclua `vine` no objeto exportado por `config/swagger.ts`, nas opções do gerador ou no JSON do CLI. Cada entrada aceita um mapeamento ou uma lista de casos. `args` compara os argumentos posicionais completos por igualdade estrutural. O primeiro caso exato vence o caso sem `args`. Para callbacks use um caso sem `args`. Uma regra em `.use(myRule(...))` pode ser referida pelo nome da declaração. O schema complementa a inferência. Use `replace: true` para substituí-lo, `optional` e `nullable` para controlar presença e nulos. Um override de campo tem prioridade final. Use caminhos como `loginValidator.items[].id`. Um mapeamento vazio `{ "schema": {} }` reconhece explicitamente uma regra que não altera o contrato.

## Diagnósticos e migração

- `strict: true` ou `--strict` transforma avisos em falhas. Por padrão, uma parte dinâmica gera aviso com localização e mantém apenas a informação estática disponível. Use `onDiagnostic(diagnostic)` na API para coletar avisos em vez de escrevê-los no stderr.
- O gerador não executa validações, consultas, transformações, callbacks nem expressões do projeto no modo AST. Regras de banco, comparações com outros campos, datas relativas e helpers opacos podem exigir mapeamento. Uma assinatura por declaration merging sem factory pode fornecer o tipo, com aviso. Há limites de profundidade e passos e detecção de ciclos na análise de macros. A análise não é um interpretador geral de TypeScript.
- Para metadados dinâmicos use, por exemplo, `overrides: { 'POST /v1/token': { summary: 'Token', requestBody: '<Login>' } }`. A chave usa o caminho Adonis antes de converter `:id` em `{id}`. O override substitui o decorator completo e o controller continua sendo verificado. Use rotas serializadas para registros dinâmicos, como laços sobre resultados de consultas. Mapped types complexos, factories arbitrárias e serializers de runtime podem exigir um schema explícito.
- Controller, módulo de rotas ou método ausente, referência local quebrada, entidade excluída ou colisão interrompem a geração. Capture `SwaggerError` e consulte `error.diagnostic` para código, arquivo, linha, coluna, rota, ação e mensagem quando disponíveis. O CLI sai com status não zero. Os documentos são montados antes da gravação. Os dois formatos são preparados em temporários, substituídos por rename individual e restaurados em caso de erro de gravação. Não há transação entre arquivos em caso de queda do processo.
- A geração padrão usa AST. `mode: 'legacy'` na API permite importar controllers para obter metadados runtime em projetos de transição. Exige módulos carregáveis pelo Node, pode executar inicializadores da aplicação e propaga erros de importação. Para validators já carregados, lê somente a estrutura de `toJSON()`. Não há fallback automático para esse modo. O CLI aceita apenas AST.
- Sem modo explícito, `json()` e `docs()` continuam lendo artefatos quando `NODE_ENV` coincide com `productionEnv` (padrão `production`). Os antigos exemplos de comando Ace dependem do boot da aplicação. O fluxo offline dispensa esses comandos e mudanças em `start/env.ts`.
- Na migração, revise os filtros, campos obrigatórios, os nomes dos componentes e os exemplos. Schemas não utilizados deixam de aparecer. Exemplos são determinísticos. `title`, `version` e `description` continuam como alternativa a `info`. Os formatos de leitura são preservados.

## Verificação local

```sh
npm run build
npm run type-check
npm test
```
