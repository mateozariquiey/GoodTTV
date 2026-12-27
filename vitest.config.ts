import { defineConfig } from "vitest/config"
import { BaseSequencer, type TestSpecification } from "vitest/node"

// La sincronización espera plazos reales (unos 5 s) y es, con diferencia, el archivo que más tarda. Vitest lo dejaba
// para la mitad de la tanda, y todo lo demás acababa antes: empezando por él, el resto se hace mientras espera.
const LARGO = "/sync/motor.test.ts"

class PrimeroElLargo extends BaseSequencer {
  public override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files)
    const largo = (file: TestSpecification): boolean => file.moduleId.endsWith(LARGO)
    return [...sorted.filter(largo), ...sorted.filter((file) => !largo(file))]
  }
}

// Cada app y cada paquete tiene su propia configuración; `bun run test` las ejecuta todas.
export default defineConfig({
  test: {
    projects: ["apps/*", "packages/*"],
    sequence: { sequencer: PrimeroElLargo },
  },
})
