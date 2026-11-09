const resolveFromBackend = (id) => require.resolve(id, { paths: [process.env.IT_BACKEND_DIR] });

const mongoose = require(resolveFromBackend('mongoose'));
const { DefinitionsFactory } = require(resolveFromBackend('@nestjs/mongoose/dist/factories/definitions.factory'));

const inspectTypeDefinition = DefinitionsFactory.inspectTypeDefinition.bind(DefinitionsFactory);

DefinitionsFactory.inspectTypeDefinition = function patchedInspectTypeDefinition(optionsOrType) {
  if (optionsOrType === mongoose.Types.ObjectId) return mongoose.Schema.Types.ObjectId;
  return inspectTypeDefinition(optionsOrType);
};

mongoose.set('updatePipeline', true);
