// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BurnMath
/// @notice 烧池托价的纯数学部分：给定池子状态，算出本份燃烧后池中应保留的代币数量
/// @dev 四个下限取最大值，即"四道闸取最紧的那一道"：
///      1. byTarget   —— 烧到市值恰好回到底线为止，不超过底线
///      2. byBudget   —— 本份最多烧掉"支付额 × 预算倍数"等值的代币（按当前池价）
///      3. byWindow   —— 池价不超过限速窗口起点价格 × (1 + 上限)
///      4. byPoolFloor —— 池中代币不低于流通量 × 保底比例
///      所有取整都朝"保留更多池中代币"的方向（向上取整的下限、向下取整的预算），保证宁可少烧、绝不超烧。
library BurnMath {
    uint256 internal constant BPS = 10_000;

    /// @notice 计算燃烧后的池中代币数量
    /// @param u 池中 BNB（已含本份加池部分）
    /// @param t 池中代币（已含本份加池部分）
    /// @param circ 流通量（已含本份用户到手代币）
    /// @param line 市值底线（BNB）
    /// @param pay 本份完整支付额（含进收款地址的 20%）
    /// @param wU 限速窗口起点的池中 BNB
    /// @param wT 限速窗口起点的池中代币
    /// @param budgetBps 燃烧预算倍数（万分比，10_000 = 1 倍）
    /// @param capBps 窗口内价格上限涨幅（万分比，500 = 5%）
    /// @param floorBps 池中代币保底占流通量的比例（万分比，3_500 = 35%）
    /// @return next 燃烧后池中代币数量；返回值等于 t 表示本份不烧
    function nextPoolTokens(
        uint256 u,
        uint256 t,
        uint256 circ,
        uint256 line,
        uint256 pay,
        uint256 wU,
        uint256 wT,
        uint256 budgetBps,
        uint256 capBps,
        uint256 floorBps
    ) internal pure returns (uint256 next) {
        if (u == 0 || t == 0 || line == 0 || wU == 0 || wT == 0) return t;
        // 市值不低于底线：不烧
        if (circ * u / t >= line) return t;

        // 1. 目标：circ * u / next == line，向上取整 → 烧后市值 ≤ 底线
        next = (u * circ + line - 1) / line;

        // 2. 预算：最多烧掉价值 pay × budgetBps / BPS 的代币，按当前池价折算，向下取整
        uint256 maxBurn = pay * t * budgetBps / (u * BPS);
        uint256 byBudget = maxBurn >= t ? 0 : t - maxBurn;
        if (byBudget > next) next = byBudget;

        // 3. 限速：u / next ≤ (wU / wT) × (BPS + capBps) / BPS，向上取整 → 烧后价格 ≤ 上限
        uint256 den = wU * (BPS + capBps);
        uint256 byWindow = (u * wT * BPS + den - 1) / den;
        if (byWindow > next) next = byWindow;

        // 4. 保底：next ≥ circ × floorBps / BPS，向上取整
        uint256 byPoolFloor = (circ * floorBps + BPS - 1) / BPS;
        if (byPoolFloor > next) next = byPoolFloor;

        if (next >= t) return t;
    }
}
