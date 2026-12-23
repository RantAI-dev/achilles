import { describe, expect, it } from 'bun:test';
import { formulaAt } from '../r1c1';

const at = (r1c1: string, row = 5, col = 3) => formulaAt({ r1c1 }, row, col);

describe('formulaAt', () => {
  it('turns relative and absolute references into A1 text', () => {
    expect(at('=R[0]C[-1]*2')).toBe('=B5*2');
    expect(at('=RC+R[-4]C[0]+R1C1+R2C[1]+R[1]C28')).toBe('=C5+C1+$A$1+D$2+$AB6');
    expect(at('=SUM(R[-4]C:R[-1]C)', 5, 27)).toBe('=SUM(AA1:AA4)');
  });

  it('reads whole rows and columns', () => {
    expect(at('=SUM(C[-2]:C[-1])+SUM(C1:C1)')).toBe('=SUM(A:B)+SUM($A:$A)');
    expect(at('=SUM(R[-1]:R[1])+SUM(R2:R3)')).toBe('=SUM(4:6)+SUM($2:$3)');
    expect(at('=C[1]')).toBe('=D:D');
  });

  it('keeps sheet names, strings and names that only look like references', () => {
    expect(at("='My R1C1'!RC[-1]&\"RC[-1] \"\"R2C2\"\"\"&Sheet2!RC")).toBe("='My R1C1'!B5&\"RC[-1] \"\"R2C2\"\"\"&Sheet2!C5");
    expect(at('=ROUND(ARC1,2)+LOG10(RC)+R2C3_x+R+C')).toBe('=ROUND(ARC1,2)+LOG10(C5)+R2C3_x+R+C');
  });

  it('gives #REF! for what falls off the sheet', () => {
    expect(at('=R[-5]C+R[0]C[-3]')).toBe('=#REF!+#REF!');
    expect(at('=SUM(R[-9]C:RC)+1')).toBe('=SUM(#REF!)+1');
    expect(at('=Sheet2!R[-9]C')).toBe('=#REF!');
    expect(at('=R[1]C', 1_048_576)).toBe('=#REF!');
    expect(at('=RC[1]', 1, 16_384)).toBe('=#REF!');
  });

  it('takes spaces around a colon and lower case', () => {
    expect(at('=SUM(R[-4]C : R[-1]C)')).toBe('=SUM(C1:C4)');
    expect(at('=sum(r[-4]c:r[-1]c)+rc[1]+r2c2')).toBe('=sum(C1:C4)+D5+$B$2');
  });

  it('cuts no sheet name that holds a hyphen', () => {
    expect(at('=Sales-East!R[-9]C')).toBeUndefined();
    expect(at('=2024-Q1!R[-9]C')).toBeUndefined();
    expect(at('=Sales-East!RC')).toBe('=Sales-East!C5');
    expect(at('=1-Rates!RC')).toBe('=1-Rates!C5');
    expect(at('=RC[-1]-Sheet2!R[-9]C')).toBe('=B5-#REF!');
    expect(at('=Total - Sheet2!R[-9]C')).toBe('=Total - #REF!');
  });

  it('gives nothing without a relative formula', () => {
    expect(formulaAt({}, 1, 1)).toBeUndefined();
  });
});
