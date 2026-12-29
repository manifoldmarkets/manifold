import { Contract } from './contract'
import { ContractMetric, getMostToWin } from './contract-metric'

const market = (answers: string[], shouldAnswersSumToOne: boolean) =>
  ({
    mechanism: 'cpmm-multi-1',
    answers: answers.map((id) => ({ id })),
    shouldAnswersSumToOne,
  } as unknown as Contract)

const metric = (answerId: string | null, YES: number, NO = 0) =>
  ({ answerId, totalShares: { YES, NO } } as unknown as ContractMetric)

describe('getMostToWin', () => {
  const oneWinner = market(['A', 'B', 'C'], true)

  it('does not add up YES on answers that cannot all win', () => {
    expect(
      getMostToWin(oneWinner, [
        metric(null, 250),
        metric('A', 150),
        metric('B', 100),
      ])
    ).toBe(150)
  })

  it('adds the NO shares of the answers that lose', () => {
    // If A wins, B and C lose.
    expect(
      getMostToWin(oneWinner, [
        metric(null, 100, 90),
        metric('A', 100),
        metric('B', 0, 60),
        metric('C', 0, 30),
      ])
    ).toBe(190)
    // C can win, so both NOs can pay.
    expect(
      getMostToWin(oneWinner, [
        metric(null, 0, 90),
        metric('A', 0, 60),
        metric('B', 0, 30),
      ])
    ).toBe(90)
  })

  it('leaves out one NO when they are on every answer', () => {
    expect(
      getMostToWin(oneWinner, [
        metric(null, 0, 120),
        metric('A', 0, 60),
        metric('B', 0, 40),
        metric('C', 0, 20),
      ])
    ).toBe(100)
  })

  it('takes in answers that were sold or that resolved', () => {
    const sold = [metric(null, 100, 60), metric('A', 100), metric('B', 0, 60)]
    // A sold answer is still one that can win, and then every NO pays.
    expect(
      getMostToWin(oneWinner, [
        metric(null, 0, 90),
        metric('A', 0, 0),
        metric('B', 0, 60),
        metric('C', 0, 30),
      ])
    ).toBe(90)
    // B resolved NO before the market did, so its NO shares are paid already.
    const resolvedB = {
      ...oneWinner,
      answers: [{ id: 'A' }, { id: 'B', resolution: 'NO' }, { id: 'C' }],
    } as unknown as Contract
    expect(getMostToWin(resolvedB, sold)).toBe(100)
    // Once the whole market resolved, the figure stays as it was.
    expect(
      getMostToWin({ ...resolvedB, isResolved: true } as Contract, sold)
    ).toBe(160)
  })

  it('keeps other markets as they were', () => {
    const independent = market(['A', 'B'], false)
    const both = [metric(null, 200), metric('A', 100), metric('B', 100)]
    expect(getMostToWin(independent, both)).toBe(200)
    const yesNo = { mechanism: 'cpmm-1' } as Contract
    expect(getMostToWin(yesNo, [metric(null, 0, 70)])).toBe(70)
    expect(getMostToWin(yesNo, [])).toBe(0)
  })
})
