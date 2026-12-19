export function createCounterDefaults(owner: string, year: number, month: number) {
  const days = Array.from({ length: new Date(year, month, 0).getDate() }, (_, index) => index + 1);
  const selection = owner === 'loja1' ? ['loja1:duplicata']
    : owner === 'loja2' ? ['loja2:pix', 'loja2:cartao', 'loja2:duplicata']
      : owner === 'loja3' ? ['loja1:pix', 'loja1:cartao'] : [];

  return {
    label: 'Contador',
    selection,
    days,
    daysByStore: {
      loja1: owner === 'loja1' || owner === 'loja3' ? days : [],
      loja2: owner === 'loja2' ? days : [],
    } as Record<string, number[]>,
  };
}
